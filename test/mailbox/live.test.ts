import { evictDurableObject, runInDurableObject } from "cloudflare:test"
import { env, exports } from "cloudflare:workers"
import { beforeAll, describe, expect, it } from "vitest"
import { stillReads } from "../../src/mail/standing.ts"
import { MAILBOX_MIGRATIONS } from "../../src/mailbox/schema.ts"
import { runtimeFor } from "../../src/workers/inbound.ts"
import { LIVE_PROTOCOL } from "../../src/workers/live.ts"
import { ADMIN, createKey } from "../helpers.ts"
import { delivery } from "./deliveries.ts"

let reader = ""
let publicKey = ""
beforeAll(async () => {
  reader = (await createKey("secret", ["read"])).key
  publicKey = (await createKey("public")).key
})

const mailbox = async (kind: "user" | "alias" = "user") => {
  const name = `live-${crypto.randomUUID().slice(0, 8)}.test`
  const domainId = `dom_${crypto.randomUUID()}`
  const id = `mbx_${crypto.randomUUID()}`
  await env.DB.prepare("insert into domains (id, name) values (?, ?)").bind(domainId, name).run()
  await env.DB.prepare("insert into mailboxes (id, domain_id, address, kind) values (?, ?, ?, ?)")
    .bind(id, domainId, `sam@${name}`, kind)
    .run()
  return { id, stub: env.MAILBOX.get(env.MAILBOX.idFromName(id)) }
}

const open = (mailboxId: string, headers: Record<string, string>) =>
  exports.default.fetch(
    new Request(`https://mailyard.test/v1/mailboxes/${mailboxId}/live`, {
      headers: { upgrade: "websocket", ...headers },
    }),
  )

/** A connected client that collects frames, so a test can wait for the next one or check none came. */
const connect = async (
  mailboxId: string,
  headers: Record<string, string> = { authorization: `Bearer ${ADMIN}` },
) => {
  const response = await open(mailboxId, headers)
  expect(response.status).toBe(101)
  const socket = response.webSocket
  if (!socket) throw new Error("no WebSocket on the response")
  socket.accept()
  const frames: Array<string> = []
  const waiters: Array<(frame: string) => void> = []
  socket.addEventListener("message", (event) => {
    const frame = String(event.data)
    const waiter = waiters.shift()
    if (waiter) waiter(frame)
    else frames.push(frame)
  })
  const next = (timeoutMs = 2000) =>
    new Promise<Record<string, unknown> | string>((resolve, reject) => {
      const parse = (frame: string) => {
        try {
          return JSON.parse(frame) as Record<string, unknown>
        } catch {
          return frame
        }
      }
      const queued = frames.shift()
      if (queued !== undefined) return resolve(parse(queued))
      const timer = setTimeout(() => reject(new Error("no frame arrived")), timeoutMs)
      waiters.push((frame) => {
        clearTimeout(timer)
        resolve(parse(frame))
      })
    })
  const quiet = async (ms = 150) => {
    await new Promise((resolve) => setTimeout(resolve, ms))
    return frames.length === 0
  }
  return { socket, response, next, quiet }
}

describe("GET /v1/mailboxes/{id}/live", () => {
  it("refuses requests that aren't an authorised WebSocket upgrade to a real mailbox", async () => {
    const { id } = await mailbox()
    const plain = await exports.default.fetch(new Request(`https://mailyard.test/v1/mailboxes/${id}/live`))
    expect(plain.status).toBe(426)
    expect((await open(id, {})).status).toBe(401)
    expect((await open(id, { authorization: "Bearer sk_wrong" })).status).toBe(401)
    expect((await open(id, { authorization: `Bearer ${publicKey}` })).status).toBe(403)
    // A read key that isn't a member of the mailbox sees nothing.
    expect((await open(id, { authorization: `Bearer ${reader}` })).status).toBe(403)
    expect((await open("mbx_missing", { authorization: `Bearer ${ADMIN}` })).status).toBe(404)
    const alias = await mailbox("alias")
    expect((await open(alias.id, { authorization: `Bearer ${ADMIN}` })).status).toBe(404)
  })

  it("greets with counts, then pushes each new message as exactly one frame", async () => {
    const { id, stub } = await mailbox()
    const client = await connect(id)
    const hello = (await client.next()) as {
      type: string
      counts: Array<{ folder: string }>
      schemaVersion: number
    }
    expect(hello).toMatchObject({ type: "hello", schemaVersion: MAILBOX_MIGRATIONS.length })
    expect(hello.counts.map((c) => c.folder)).toContain("inbox")
    expect(await stub.liveConnections()).toBe(1)

    await stub.deliver(delivery({ id: "inb_live1", subject: "Live one" }))
    const frame = (await client.next()) as {
      type: string
      message: { id: string }
      thread: { subject: string }
    }
    expect(frame).toMatchObject({
      type: "message.added",
      message: { id: "inb_live1" },
      thread: { subject: "Live one" },
    })
    expect(await client.quiet()).toBe(true)

    // A redelivery stores nothing and pushes nothing.
    await stub.deliver(delivery({ id: "inb_live1", subject: "Live one" }))
    expect(await client.quiet()).toBe(true)
    client.socket.close(1000, "done")
  })

  it("keeps the socket across hibernation: evicted, the object still pushes the next message", async () => {
    const { id, stub } = await mailbox()
    const client = await connect(id)
    await client.next()
    await evictDurableObject(stub)
    await stub.deliver(delivery({ id: "inb_after_evict", subject: "After eviction" }))
    expect(await client.next()).toMatchObject({ type: "message.added", message: { id: "inb_after_evict" } })
    expect(await stub.liveConnections()).toBe(1)
    client.socket.close(1000, "done")
  })

  it("answers ping without waking the object, and counts on request", async () => {
    const { id } = await mailbox()
    const client = await connect(id)
    await client.next()
    client.socket.send("ping")
    expect(await client.next()).toBe("pong")
    client.socket.send(JSON.stringify({ type: "counts" }))
    expect(await client.next()).toMatchObject({ type: "counts" })
    client.socket.send("nonsense")
    expect(await client.next()).toMatchObject({ type: "error" })
    client.socket.close(1000, "done")
  })

  it("pushes thread, label and draft changes", async () => {
    const { id, stub } = await mailbox()
    await stub.deliver(delivery({ id: "inb_chg" }))
    const client = await connect(id)
    await client.next()
    const threadId = (await stub.message("inb_chg"))?.threadId ?? ""
    await stub.updateThreads([threadId], { seen: true })
    expect(await client.next()).toMatchObject({
      type: "threads.changed",
      threads: [{ id: threadId, unreadCount: 0 }],
    })
    await stub.createLabel({ name: "Live" })
    expect(await client.next()).toMatchObject({ type: "labels.changed", labels: [{ name: "Live" }] })
    const { draft } = await stub.saveDraft({
      subject: "Draft",
      to: [{ name: null, address: "x@example.org" }],
    })
    // Each frame about drafts says how many there are now, so no badge waits for another event.
    const drafts = (threads: number) =>
      expect.arrayContaining([{ folder: "drafts", threads, unreadThreads: 0 }])
    expect(await client.next()).toMatchObject({
      type: "drafts.changed",
      drafts: [{ subject: "Draft" }],
      counts: drafts(1),
      scheduled: 0,
    })
    await stub.scheduleDraft(draft.id, { inMs: 60_000 })
    expect(await client.next()).toMatchObject({ type: "drafts.changed", counts: drafts(0), scheduled: 1 })
    await stub.deleteDraft(draft.id)
    expect(await client.next()).toMatchObject({
      type: "drafts.changed",
      removedDraftIds: [draft.id],
      counts: drafts(0),
      scheduled: 0,
    })
    client.socket.close(1000, "done")
  })

  it("accepts the key as a subprotocol, since browsers can't set headers on a WebSocket", async () => {
    const { id } = await mailbox()
    const client = await connect(id, { "sec-websocket-protocol": `${LIVE_PROTOCOL}, bearer.${ADMIN}` })
    expect(client.response.headers.get("sec-websocket-protocol")).toBe(LIVE_PROTOCOL)
    expect(await client.next()).toMatchObject({ type: "hello" })
    client.socket.close(1000, "done")
  })
})

describe("when access to a mailbox ends", () => {
  /** A key given this mailbox, connected, with its last access check long ago. */
  const reading = async () => {
    const box = await mailbox()
    const { key, apiKey } = await createKey("secret", ["read"])
    await env.DB.prepare("insert into mailbox_members (mailbox_id, api_key_id, role) values (?, ?, 'viewer')")
      .bind(box.id, apiKey.id)
      .run()
    const client = await connect(box.id, { authorization: `Bearer ${key}` })
    expect(await client.next()).toMatchObject({ type: "hello" })
    const closed = new Promise<number>((resolve) =>
      client.socket.addEventListener("close", (event) => resolve(event.code)),
    )
    const age = () =>
      runInDurableObject(box.stub, (_, state) => {
        for (const ws of state.getWebSockets())
          ws.serializeAttachment({ ...(ws.deserializeAttachment() as object), checkedAt: 0 })
      })
    return { ...box, client, closed, age, keyId: apiKey.id }
  }

  it.each([
    ["the key is revoked", "update api_keys set revoked_at = 1 where id = ?"],
    ["the key leaves the mailbox", "delete from mailbox_members where api_key_id = ?"],
  ])("closes the socket and sends nothing more once %s", async (_, statement) => {
    const { stub, client, closed, age, keyId } = await reading()
    await env.DB.prepare(statement).bind(keyId).run()
    await age()
    await stub.deliver(delivery({ id: "inb_private", subject: "Not for them" }))
    expect(await client.quiet()).toBe(true)
    expect(await closed).toBe(1008)
  })

  it("asks before answering a client's own request too", async () => {
    const { client, closed, age, keyId } = await reading()
    await env.DB.prepare("update api_keys set revoked_at = 1 where id = ?").bind(keyId).run()
    await age()
    client.socket.send(JSON.stringify({ type: "resume", since: 0 }))
    expect(await client.quiet()).toBe(true)
    expect(await closed).toBe(1008)
  })

  it("ends with the session it was opened in, and with the person's place in the workspace", async () => {
    const box = await mailbox()
    const memberId = `mem_${crypto.randomUUID()}`
    await env.DB.prepare(
      "insert into members (id, email, name, role, created_at) values (?, ?, 'Ada', 'viewer', 1)",
    )
      .bind(memberId, `${memberId}@example.org`)
      .run()
    const session = `ses_${crypto.randomUUID()}`
    const later = Date.now() + 86_400_000
    await env.DB.prepare(
      "insert into sessions (id, token_hash, key_id, via, member_id, created_at, last_seen_at, expires_at, absolute_expires_at) values (?, ?, ?, 'session-member', ?, 1, 1, ?, ?)",
    )
      .bind(session, session, memberId, memberId, later, later)
      .run()
    const reads = () =>
      runtimeFor(env).runPromise(stillReads({ keyId: memberId, member: true, sessionId: session }, box.id))
    expect(await reads()).toBe(true)
    await env.DB.prepare("update members set removed_at = 1 where id = ?").bind(memberId).run()
    expect(await reads()).toBe(false)
    await env.DB.prepare("update members set removed_at = null where id = ?").bind(memberId).run()
    expect(await reads()).toBe(true)
    await env.DB.prepare("update sessions set ended_at = 1 where id = ?").bind(session).run()
    expect(await reads()).toBe(false)
  })

  it("keeps sending, in order, to a client whose access still stands", async () => {
    const { stub, client, age } = await reading()
    await age()
    const subjects = ["One", "Two", "Three"]
    await Promise.all(subjects.map((subject, i) => stub.deliver(delivery({ id: `inb_order${i}`, subject }))))
    const seqs: Array<number> = []
    for (const _ of subjects) seqs.push(((await client.next()) as { seq: number }).seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    expect(await client.quiet()).toBe(true)
    client.socket.close(1000, "done")
  })

  it("closes quietly when a client vanishes without a close code", async () => {
    const { stub } = await reading()
    await runInDurableObject(stub, async (mailboxObject, state) => {
      const [ws] = state.getWebSockets()
      if (!ws) throw new Error("no socket")
      await expect(mailboxObject.webSocketClose(ws, 1006, "")).resolves.toBeUndefined()
    })
  })
})
