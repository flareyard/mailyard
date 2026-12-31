import { env } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import { beforeAll, describe, expect, it } from "vitest"
import { purgeSystemCopies, renderedKey, retryDeferred, sendBulkMessage } from "../src/domain/outbox.ts"
import { SendDeferred, Sender } from "../src/kit/Sender.ts"
import { runtimeFor } from "../src/workers/inbound.ts"
import { installDohFixture } from "./dns.ts"
import { ADMIN, call, createKey, json } from "./helpers.ts"

/**
 * What the message log and the inbound ledger keep, and who can read them: Mailyard's own mail has no
 * readable body and its stored copy goes once delivery settles; a mailbox's mail follows mailbox access.
 */
installDohFixture()

const uid = () => crypto.randomUUID().slice(0, 8)
const run = runtimeFor(env)

type Row = { id: string; stream: string; subject: string }
const list = async (key: string, query = "") =>
  (await json<{ messages: Array<Row> }>(await call(`/v1/messages?limit=100${query}`, { key }))).messages.map(
    (m) => m.id,
  )

const tool = async (key: string, name: string, args: unknown) => {
  const res = await call("/mcp", {
    method: "POST",
    key,
    headers: { accept: "application/json, text/event-stream" },
    json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  })
  const text = await res.text()
  const data = text.startsWith("{") ? text : (text.match(/^data: (.*)$/m)?.[1] ?? "{}")
  return (JSON.parse(data) as { result: { isError?: boolean } }).result
}

const systemMail = (to: string, key = uid()) =>
  sendBulkMessage({
    stream: "system",
    message: {
      from: { email: "hello@people.mailyard.test" },
      to: [{ email: to }],
      subject: "From Mailyard",
      html: "<p>private body</p>",
      text: "private body",
    },
    contactId: null,
    campaignId: null,
    idempotencyKey: `test:${key}`,
  })

const rowOf = (id: string) =>
  env.DB.prepare("select status, rendered_key as key from messages_out where id = ?")
    .bind(id)
    .first<{ status: string; key: string | null }>()

const deferring = Sender.of({
  send: () => Effect.fail(new SendDeferred({ code: "E_RATE", message: "try later" })),
})

describe("Mailyard's own mail", () => {
  it("drops the stored copy once it is sent", async () => {
    const { id, status } = await run.runPromise(systemMail(`own-${uid()}@example.org`))
    expect(status).toBe("sent")
    expect(await env.STORE.get(renderedKey(id))).toBeNull()
    expect((await rowOf(id))?.key).toBeNull()
  })

  it("keeps a deferred copy only until the retry sends it", async () => {
    const { id, status } = await run.runPromise(
      systemMail(`own-${uid()}@example.org`).pipe(Effect.provideService(Sender, deferring)),
    )
    expect(status).toBe("deferred")
    expect(await env.STORE.get(renderedKey(id))).not.toBeNull()
    expect(await run.runPromise(retryDeferred(id))).toBe("sent")
    expect(await env.STORE.get(renderedKey(id))).toBeNull()
  })

  it("never returns a body that is still stored, to anyone", async () => {
    const { id } = await run.runPromise(
      systemMail(`own-${uid()}@example.org`).pipe(Effect.provideService(Sender, deferring)),
    )
    const res = await call(`/v1/messages/${id}`, { key: ADMIN })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(JSON.parse(text)).toMatchObject({ id, stream: "system", rendered: null, headers: [] })
    expect(text).not.toContain("private body")
    expect((await call(`/v1/messages/${id}/raw`, { key: ADMIN })).status).toBe(404)
  })

  it("the hourly sweep removes copies stored before this, and leaves one still waiting to be sent", async () => {
    const old = `old-${uid()}`
    const waiting = `waiting-${uid()}`
    const stranded = `stranded-${uid()}`
    const other = `other-${uid()}`
    const insert = (id: string, stream: string, status: string, at: number) =>
      env.DB.prepare(
        "insert into messages_out (id, stream, recipient, sender, subject, status, rendered_key, created_at) values (?, ?, 'a@example.org', 'b@example.org', 's', ?, ?, ?)",
      )
        .bind(id, stream, status, renderedKey(id), at)
        .run()
    const now = Date.now()
    await insert(old, "system", "delivered", now - 1000)
    await insert(waiting, "system", "deferred", now - 1000)
    await insert(stranded, "system", "queued", now - 25 * 3_600_000)
    await insert(other, "transactional", "delivered", now - 1000)
    for (const id of [old, waiting, stranded, other]) await env.STORE.put(renderedKey(id), "{}")
    expect(await run.runPromise(purgeSystemCopies(now))).toBeGreaterThanOrEqual(2)
    expect(await env.STORE.get(renderedKey(old))).toBeNull()
    expect((await rowOf(old))?.key).toBeNull()
    expect(await env.STORE.get(renderedKey(stranded))).toBeNull()
    expect(await env.STORE.get(renderedKey(waiting))).not.toBeNull()
    expect(await env.STORE.get(renderedKey(other))).not.toBeNull()
  })
})

describe("a mailbox's mail in the logs", () => {
  let mine = { id: "", address: "" }
  let theirs = { id: "", address: "" }
  let reader = ""
  let outsider = ""
  const sent = { mine: `out-${uid()}`, theirs: `out-${uid()}`, app: `out-${uid()}` }
  const inbound = { mine: `inb-${uid()}`, theirs: `inb-${uid()}`, nowhere: `inb-${uid()}` }
  const person = `person-${uid()}@example.net`
  let contactId = ""

  beforeAll(async () => {
    const domain = `privacy-${uid()}.test`
    await call("/v1/domains", { method: "POST", key: ADMIN, json: { name: domain } })
    const box = async (local: string) =>
      json<{ id: string; address: string }>(
        await call("/v1/mailboxes", {
          method: "POST",
          key: ADMIN,
          json: { address: `${local}@${domain}`, kind: "user", displayName: local },
        }),
      )
    mine = await box("mine")
    theirs = await box("theirs")
    const member = await createKey("secret", ["read"])
    reader = member.key
    outsider = (await createKey("secret", ["read"])).key
    await call(`/v1/mailboxes/${mine.id}/members`, {
      method: "PUT",
      key: ADMIN,
      json: { members: [{ apiKeyId: member.apiKey.id, role: "viewer" }] },
    })
    const contact = await json<{ id?: string; contact?: { id: string } }>(
      await call("/v1/contacts", { method: "POST", key: ADMIN, json: { email: person } }),
    )
    contactId = contact.id ?? contact.contact?.id ?? ""
    expect(contactId).not.toBe("")
    const now = Date.now()
    const body = JSON.stringify({
      from: { email: "x@example.org" },
      to: [{ email: person }],
      subject: "s",
      text: "mailbox body",
    })
    for (const [id, stream, mailboxId] of [
      [sent.mine, "mailbox", mine.id],
      [sent.theirs, "mailbox", theirs.id],
      [sent.app, "transactional", null],
    ] as const) {
      await env.DB.prepare(
        "insert into messages_out (id, stream, mailbox_id, recipient, sender, subject, status, rendered_key, created_at) values (?, ?, ?, ?, 'x@example.org', ?, 'delivered', ?, ?)",
      )
        .bind(id, stream, mailboxId, person, `subject ${id}`, renderedKey(id), now)
        .run()
      await env.STORE.put(renderedKey(id), body)
      await env.DB.prepare(
        "insert into events (id, contact_id, name, data, at) values (?, ?, 'email.delivered', ?, ?)",
      )
        .bind(`ev-${id}`, contactId, JSON.stringify({ messageId: id, subject: `subject ${id}` }), now)
        .run()
    }
    for (const [id, mailboxId] of [
      [inbound.mine, mine.id],
      [inbound.theirs, theirs.id],
      [inbound.nowhere, null],
    ] as const) {
      const resolution = mailboxId
        ? JSON.stringify({
            via: "mailbox",
            matched: { id: mailboxId, address: "a@b.test" },
            tag: null,
            mailboxIds: [mailboxId],
          })
        : null
      await env.DB.prepare(
        "insert into inbound_messages (id, sha256, raw_key, size, envelope_from, envelope_to, subject, from_address, status, resolution, received_at) values (?, ?, 'raw/x', 1, ?, 'a@b.test', ?, ?, ?, ?, ?)",
      )
        .bind(id, id, person, `subject ${id}`, person, mailboxId ? "filed" : "held", resolution, now)
        .run()
      if (mailboxId)
        await env.DB.prepare("insert into inbound_deliveries (inbound_id, mailbox_id, at) values (?, ?, ?)")
          .bind(id, mailboxId, now)
          .run()
    }
  })

  it("lists only the mailboxes a key was given, next to the workspace's own sends", async () => {
    const seen = await list(reader, `&recipient=${person}`)
    expect(seen.sort()).toEqual([sent.mine, sent.app].sort())
    expect(await list(outsider, `&recipient=${person}`)).toEqual([sent.app])
    expect((await list(ADMIN, `&recipient=${person}`)).length).toBe(3)
  })

  it("answers 404 for another mailbox's message, its source and its MCP status", async () => {
    for (const path of [`/v1/messages/${sent.theirs}`, `/v1/messages/${sent.theirs}/raw`]) {
      expect((await call(path, { key: reader })).status).toBe(404)
      expect((await call(path, { key: ADMIN })).status).toBe(200)
    }
    for (const path of [`/v1/messages/${sent.mine}`, `/v1/messages/${sent.mine}/raw`])
      expect((await call(path, { key: reader })).status).toBe(200)
    expect((await tool(reader, "message_status", { messageId: sent.theirs })).isError).toBe(true)
    expect((await tool(reader, "message_status", { messageId: sent.mine })).isError).toBeFalsy()
  })

  it("keeps the inbound ledger to the key's mailboxes", async () => {
    const ledger = async (key: string) =>
      (
        await json<{ messages: Array<{ id: string }> }>(await call("/v1/inbound?limit=100", { key }))
      ).messages.map((m) => m.id)
    expect(await ledger(reader)).toEqual([inbound.mine])
    expect(await ledger(outsider)).toEqual([])
    expect(await ledger(ADMIN)).toEqual(expect.arrayContaining(Object.values(inbound)))
    expect((await call(`/v1/inbound/${inbound.mine}`, { key: reader })).status).toBe(200)
    for (const id of [inbound.theirs, inbound.nowhere])
      expect((await call(`/v1/inbound/${id}`, { key: reader })).status).toBe(404)
  })

  it("leaves other mailboxes' mail out of a contact's timeline", async () => {
    const timeline = async (key: string) =>
      (await call(`/v1/contacts/${contactId}/timeline?limit=100`, { key })).text()
    const seen = await timeline(reader)
    for (const id of [sent.mine, sent.app, inbound.mine]) expect(seen).toContain(`subject ${id}`)
    for (const id of [sent.theirs, inbound.theirs, inbound.nowhere]) expect(seen).not.toContain(id)
    expect(await timeline(ADMIN)).toContain(`subject ${inbound.theirs}`)
  })

  it("names inbound senders only to callers who read every mailbox", async () => {
    const senders = async (key: string) =>
      JSON.stringify(await json(await call("/v1/stats/inbound?range=24h", { key })))
    expect(await senders(ADMIN)).toContain(person)
    expect(await senders(reader)).not.toContain(person)
  })
})
