import { env, exports } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import { unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { exportChunk, finishExport, PART_SIZE, planExport } from "../../src/exports/exporter.ts"
import { mboxEntry, parseMbox } from "../../src/imports/mbox.ts"
import { appLayer } from "../../src/layers.ts"
import { handleEmail } from "../../src/workers/inbound.ts"
import { installDohFixture } from "../dns.ts"
import { ADMIN, call, json } from "../helpers.ts"
import { largeMessage, simpleMessage } from "../inbound/messages.ts"

installDohFixture()

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const mailbox = async (local: string) => {
  const domain = `wf-${crypto.randomUUID().slice(0, 8)}.test`
  await call("/v1/domains", { method: "POST", key: ADMIN, json: { name: domain } })
  return json<{ id: string; address: string }>(
    await call("/v1/mailboxes", {
      method: "POST",
      key: ADMIN,
      json: { address: `${local}@${domain}`, kind: "user" },
    }),
  )
}

const receive = async (raw: Uint8Array, to: string) => {
  const outcome = await handleEmail(
    {
      from: "ada@example.org",
      to,
      headers: new Headers(),
      raw: new Blob([raw]).stream(),
      rawSize: raw.byteLength,
      setReject: () => {},
    } as unknown as ForwardableEmailMessage,
    env,
  )
  if (outcome?.outcome !== "filed") throw new Error(JSON.stringify(outcome))
}

/** Waits for a Workflow-driven job to settle, reading its row like the API does. */
const settle = async <T extends { status: string }>(read: () => Promise<T>, timeoutMs = 60_000) => {
  const started = Date.now()
  for (;;) {
    const current = await read()
    if (!["pending", "running"].includes(current.status)) return current
    if (Date.now() - started > timeoutMs) throw new Error(`still ${current.status} after ${timeoutMs} ms`)
    await sleep(100)
  }
}

describe("export, then re-import the export", () => {
  it("round-trips: the re-imported mailbox holds the same messages, byte for byte", async () => {
    const source = await mailbox("source")
    const subjects = ["First", "From the start", "Résumé attached", "Last"]
    for (const [i, subject] of subjects.entries()) {
      const body =
        i === 1 ? "From here on, the line starts with From.\r\n>From quoted already" : `Message ${i}`
      await receive(
        simpleMessage({ to: source.address, subject, body, messageId: `<rt-${i}@example.org>` }),
        source.address,
      )
    }
    const started = await json<{ id: string; status: string }>(
      await call(`/v1/mailboxes/${source.id}/exports`, { method: "POST", key: ADMIN }),
    )
    const done = await settle(() =>
      call(`/v1/mailboxes/${source.id}/exports/${started.id}`, { key: ADMIN }).then((r) =>
        json<{ status: string; messageCount: number; downloads: { mbox: string; zip: string } }>(r),
      ),
    )
    expect(done).toMatchObject({ status: "complete", messageCount: 4 })

    // Both files download through their signed links.
    const mbox = new Uint8Array(
      await (await exports.default.fetch(new Request(done.downloads.mbox))).arrayBuffer(),
    )
    const zip = new Uint8Array(
      await (await exports.default.fetch(new Request(done.downloads.zip))).arrayBuffer(),
    )
    expect(parseMbox(mbox)).toHaveLength(4)
    const entries = unzipSync(zip)
    expect(Object.keys(entries)).toHaveLength(4)
    expect(Object.keys(entries).every((name) => /^inbox\/\d{4}-\d{2}-\d{2}-inb_.+\.eml$/.test(name))).toBe(
      true,
    )

    // The export completes the mailbox's removal precondition.
    expect(await json(await call(`/v1/mailboxes/${source.id}`, { key: ADMIN }))).toMatchObject({
      lastExport: { status: "complete", messageCount: 4 },
    })

    const target = await mailbox("target")
    const imported = await json<{ id: string }>(
      await call(`/v1/mailboxes/${target.id}/imports`, {
        method: "POST",
        key: ADMIN,
        json: { source: "mbox", exportId: started.id },
      }),
    )
    const result = await settle(() =>
      call(`/v1/mailboxes/${target.id}/imports/${imported.id}`, { key: ADMIN }).then((r) =>
        json<{ status: string; totals: { source: number; imported: number }; accountedFor: boolean }>(r),
      ),
    )
    expect(result).toMatchObject({
      status: "complete",
      totals: { source: 4, imported: 4 },
      accountedFor: true,
    })

    const original = (await env.MAILBOX.get(env.MAILBOX.idFromName(source.id)).messages({ limit: 50 }))
      .messages
    const copy = (await env.MAILBOX.get(env.MAILBOX.idFromName(target.id)).messages({ limit: 50 })).messages
    const key = (m: { messageId: string | null; subject: string; rawKey: string; size: number }) =>
      `${m.messageId}|${m.subject}|${m.rawKey}|${m.size}`
    // Same Message-IDs and subjects, and the same raw object: the bytes came back identical.
    expect(copy.map(key).sort()).toEqual(original.map(key).sort())
  }, 120_000)

  it("restores folders, labels, flags and drafts into a new mailbox, once", async () => {
    const source = await mailbox("filed")
    const box = env.MAILBOX.get(env.MAILBOX.idFromName(source.id))
    for (const n of [0, 1, 2])
      await receive(
        simpleMessage({
          to: source.address,
          subject: `Subject ${n}`,
          body: "x",
          messageId: `<f-${n}@example.org>`,
        }),
        source.address,
      )
    const [m2, m1, m0] = (await box.messages({})).messages
    if (!m0 || !m1 || !m2) throw new Error("three messages expected")
    const label = await box.ensureLabel("Reçus, 2026")
    await box.addLabelsToMessage(m0.id, [label.id])
    await box.updateMessages([m0.id], { seen: true, starred: true, answered: true })
    await box.updateMessages([m1.id], { folder: "trash" })
    await env.STORE.put(`upl/${source.id}/file`, "contents of the file")
    await box.saveDraft({
      inReplyTo: m0.messageId,
      references: [m0.messageId as string],
      replyMode: "reply",
      sourceMessageId: m0.id,
      threadId: m0.threadId,
      from: source.address,
      to: [{ name: "Ada", address: "ada@example.org" }],
      bcc: [{ name: null, address: "quiet@example.org" }],
      subject: "Re: Subject 0",
      bodyText: "Two lines,\nno newline at the end",
      bodyHtml: "<p>Two lines</p>",
      attachments: [{ key: `upl/${source.id}/file`, filename: "reçu.txt", mimeType: "text/plain", size: 20 }],
    })
    await box.saveDraft({ subject: "", bodyText: "nobody yet" })

    const started = await json<{ id: string }>(
      await call(`/v1/mailboxes/${source.id}/exports`, { method: "POST", key: ADMIN }),
    )
    const done = await settle(() =>
      call(`/v1/mailboxes/${source.id}/exports/${started.id}`, { key: ADMIN }).then((r) =>
        json<{ status: string; messageCount: number; error: string | null }>(r),
      ),
    )
    expect(done).toMatchObject({ status: "complete", messageCount: 3, error: null })

    const restore = async (into: string) => {
      const { id } = await json<{ id: string }>(
        await call(`/v1/mailboxes/${into}/imports`, {
          method: "POST",
          key: ADMIN,
          json: { source: "mbox", exportId: started.id },
        }),
      )
      const r = await settle(() =>
        call(`/v1/mailboxes/${into}/imports/${id}`, { key: ADMIN }).then((res) =>
          json<{ status: string; totals: Record<string, number> }>(res),
        ),
      )
      return r.totals
    }
    const target = await mailbox("restored")
    expect(await restore(target.id)).toMatchObject({ source: 5, imported: 5, failed: 0 })
    const copy = env.MAILBOX.get(env.MAILBOX.idFromName(target.id))
    const byId = new Map((await copy.messages({})).messages.map((m) => [m.messageId, m]))
    const names = new Map((await copy.labels()).map((l) => [l.id, l.name]))
    const r0 = byId.get(m0.messageId)
    expect(r0).toMatchObject({
      folder: "inbox",
      seen: true,
      starred: true,
      answered: true,
      rawKey: m0.rawKey,
    })
    expect(r0?.receivedAt).toBe(m0.receivedAt)
    expect(r0?.labelIds.map((id) => names.get(id))).toEqual(["Reçus, 2026"])
    expect(byId.get(m1.messageId)).toMatchObject({ folder: "trash" })
    expect(byId.get(m2.messageId)).toMatchObject({ folder: "inbox", seen: false, starred: false })

    const drafts = await copy.drafts({})
    const reply = drafts.find((d) => d.subject !== "")
    expect(drafts.map((d) => d.bodyText).sort()).toEqual(
      ["Two lines,\nno newline at the end", "nobody yet"].sort(),
    )
    expect(reply).toMatchObject({
      // The old address isn't this mailbox's to send from.
      from: null,
      to: [{ name: "Ada", address: "ada@example.org" }],
      bcc: [{ name: null, address: "quiet@example.org" }],
      bodyHtml: "<p>Two lines</p>",
      status: "draft",
      threadId: r0?.threadId,
      sourceMessageId: r0?.id,
    })
    const [file] = reply?.attachments ?? []
    expect(file).toMatchObject({ filename: "reçu.txt", mimeType: "text/plain" })
    expect(file?.key.startsWith(`upl/${target.id}/`)).toBe(true)
    expect(await (await env.STORE.get(file?.key as string))?.text()).toBe("contents of the file")

    // The same file again, into the copy or back into the original, adds nothing.
    expect(await restore(target.id)).toMatchObject({ source: 5, imported: 0, duplicates: 5 })
    expect(await restore(source.id)).toMatchObject({ source: 5, imported: 0, duplicates: 5 })
    expect(await copy.draftCount()).toBe(2)
  }, 120_000)

  it("files a Google Takeout mbox by its Gmail labels, drafts left out", async () => {
    const target = await mailbox("takeout")
    const entry = (labels: string, n: number) =>
      mboxEntry(
        new TextEncoder().encode(
          `X-GM-THRID: ${n}\r\nX-Gmail-Labels: ${labels}\r\nFrom: ada@example.org\r\nSubject: T${n}\r\nMessage-ID: <t-${n}@example.org>\r\n\r\nx\r\n`,
        ),
        "ada@example.org",
        Date.parse("2026-10-17T09:00:00Z"),
      )
    const key = `upl/${target.id}/takeout`
    await env.STORE.put(
      key,
      new Blob([
        entry("Inbox,Unread,Work", 1),
        entry("Sent,Opened", 2),
        entry("Spam", 3),
        entry("Drafts", 4),
      ]),
    )
    const { id } = await json<{ id: string }>(
      await call(`/v1/mailboxes/${target.id}/imports`, {
        method: "POST",
        key: ADMIN,
        json: { source: "mbox", uploadKey: key },
      }),
    )
    const done = await settle(() =>
      call(`/v1/mailboxes/${target.id}/imports/${id}`, { key: ADMIN }).then((r) =>
        json<{ status: string; totals: Record<string, number>; accountedFor: boolean }>(r),
      ),
    )
    expect(done).toMatchObject({
      status: "complete",
      totals: { source: 4, imported: 3, skipped: 1 },
      accountedFor: true,
    })
    const box = env.MAILBOX.get(env.MAILBOX.idFromName(target.id))
    const placed = (await box.messages({})).messages.map((m) => `${m.subject} ${m.folder} ${m.seen}`)
    expect(placed.sort()).toEqual(["T1 inbox false", "T2 sent true", "T3 spam true"])
    expect((await box.labels()).map((l) => l.name)).toEqual(["Work"])
  }, 60_000)

  it("stops a step as soon as it has enough to upload, even within a page of large messages", async () => {
    const big = await mailbox("heavy")
    for (let i = 0; i < 4; i++) {
      const { raw } = largeMessage(6 * 1024 * 1024)
      raw[raw.length - 12] = 48 + i
      await receive(raw, big.address)
    }
    const id = `exp_${crypto.randomUUID()}`
    await env.DB.prepare(
      "insert into mailbox_exports (id, mailbox_id, status, format) values (?, ?, 'pending', 'both')",
    )
      .bind(id, big.id)
      .run()
    const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof appLayer>>>) =>
      Effect.runPromise(effect.pipe(Effect.provide(appLayer(env))))
    await run(planExport(id))
    expect(await run(exportChunk(id))).toEqual({ done: false, messages: 2 })
    while (!(await run(exportChunk(id))).done) {}
    expect(await run(finishExport(id))).toMatchObject({ messages: 4, missing: 0 })
  }, 120_000)

  it("writes large mailboxes in equal 8 MiB parts and still opens as one zip", async () => {
    const big = await mailbox("big")
    for (let i = 0; i < 3; i++) {
      const { raw } = largeMessage(6 * 1024 * 1024)
      // Distinct bytes per message, so each is its own object.
      raw[raw.length - 12] = 48 + i
      await receive(raw, big.address)
    }
    const started = await json<{ id: string }>(
      await call(`/v1/mailboxes/${big.id}/exports`, { method: "POST", key: ADMIN }),
    )
    const done = await settle(
      () =>
        call(`/v1/mailboxes/${big.id}/exports/${started.id}`, { key: ADMIN }).then((r) =>
          json<{ status: string; size: number; zipSize: number; downloads: { zip: string } }>(r),
        ),
      180_000,
    )
    expect(done.status).toBe("complete")
    expect(done.size).toBeGreaterThan(2 * PART_SIZE)
    expect(done.zipSize).toBeGreaterThan(2 * PART_SIZE)
    const zip = new Uint8Array(
      await (await exports.default.fetch(new Request(done.downloads.zip))).arrayBuffer(),
    )
    expect(zip.byteLength).toBe(done.zipSize)
    expect(Object.keys(unzipSync(zip))).toHaveLength(3)
    const leftovers = await env.STORE.list({ prefix: `exports/${started.id}/` })
    expect(leftovers.objects.map((o) => o.key).sort()).toEqual([
      `exports/${started.id}/mailbox.mbox`,
      `exports/${started.id}/mailbox.zip`,
    ])
  }, 240_000)

  it("exports an empty mailbox as valid empty files", async () => {
    const empty = await mailbox("empty")
    const started = await json<{ id: string }>(
      await call(`/v1/mailboxes/${empty.id}/exports`, { method: "POST", key: ADMIN }),
    )
    const done = await settle(() =>
      call(`/v1/mailboxes/${empty.id}/exports/${started.id}`, { key: ADMIN }).then((r) =>
        json<{ status: string; messageCount: number; downloads: { zip: string } }>(r),
      ),
    )
    expect(done).toMatchObject({ status: "complete", messageCount: 0 })
    const zip = new Uint8Array(
      await (await exports.default.fetch(new Request(done.downloads.zip))).arrayBuffer(),
    )
    expect(Object.keys(unzipSync(zip))).toEqual([])
  })
})
