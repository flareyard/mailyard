import { env } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { afterEach, describe, expect, it } from "vitest"
import { Bindings } from "../../src/Bindings.ts"
import { stopEndedPush } from "../../src/domain/sessions.ts"
import { SecretBox } from "../../src/domain/webhooks.ts"
import { notifyAlertPush, resetVapidCache } from "../../src/push/notifications.ts"
import { fromB64url } from "../../src/push/webPush.ts"
import { handleEmail, runtimeFor } from "../../src/workers/inbound.ts"
import { goodDomain, installDohFixture, setDns } from "../dns.ts"
import { ADMIN, call, createKey, json } from "../helpers.ts"
import { decrypt, subscriber } from "./subscriber.ts"

/**
 * HAL-3369: Web Push end to end. Real filing and assignment send to a fake push service on
 * https://push.test, and each body is decrypted with the subscribing browser's own keys.
 */
installDohFixture()

const uid = () => crypto.randomUUID().slice(0, 8)
const admin = (path: string, method = "GET", body?: unknown) =>
  call(path, { method, key: ADMIN, ...(body !== undefined ? { json: body } : {}) })

type Sub = Awaited<ReturnType<typeof subscriber>>
const browsers = new Map<string, Sub>()
const received: Array<{ endpoint: string; headers: Record<string, string>; body: Uint8Array }> = []
let status = 201
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init)
  if (new URL(request.url).hostname !== "push.test") return realFetch(input, init)
  received.push({
    endpoint: request.url,
    headers: Object.fromEntries(request.headers),
    body: new Uint8Array(await request.arrayBuffer()),
  })
  return new Response(null, { status })
}) as typeof fetch
afterEach(() => {
  received.length = 0
  status = 201
})

/** What each browser was sent, decrypted. */
const notifications = async () =>
  Promise.all(
    received.map(async (r) => {
      const sub = browsers.get(r.endpoint)
      if (!sub) throw new Error(`no browser for ${r.endpoint}`)
      return {
        endpoint: r.endpoint,
        ...(JSON.parse((await decrypt(r.body, sub)).text) as Record<string, string>),
      }
    }),
  )

const subscribe = async (key: string, device = "Test browser") => {
  const sub = await subscriber()
  const endpoint = `https://push.test/send/${uid()}`
  browsers.set(endpoint, sub)
  const res = await call("/v1/push/subscriptions", {
    method: "POST",
    key,
    json: { endpoint, keys: { p256dh: sub.p256dh, auth: sub.authB64 }, device },
  })
  expect(res.status).toBe(200)
  return { endpoint, id: (await json<{ id: string }>(res)).id }
}

const setup = async () => {
  const domain = `pu-${uid()}.test`
  setDns(goodDomain(domain))
  await admin("/v1/domains", "POST", { name: domain })
  const box = await json<{ id: string; address: string }>(
    await admin("/v1/mailboxes", "POST", { address: `team@${domain}`, kind: "shared" }),
  )
  return { domain, box }
}

const receive = async (to: string, subject: string) => {
  const raw = `From: Ada Lovelace <ada@example.org>\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${uid()}@example.org>\r\nDate: ${new Date().toUTCString()}\r\n\r\nHello\r\n`
  const bytes = new TextEncoder().encode(raw)
  await handleEmail(
    {
      from: "ada@example.org",
      to,
      headers: new Headers(),
      raw: new Blob([bytes]).stream(),
      rawSize: bytes.byteLength,
      canBeForwarded: true,
      setReject: () => {},
      forward: async () => {},
      reply: async () => {},
    } as unknown as ForwardableEmailMessage,
    env,
  )
}

describe("Web Push (HAL-3369)", () => {
  it("serves a stable VAPID key and signs each push with it", async () => {
    const a = await json<{ publicKey: string }>(await admin("/v1/push/vapid-key"))
    const b = await json<{ publicKey: string }>(await admin("/v1/push/vapid-key"))
    expect(a.publicKey).toBe(b.publicKey)
    expect(fromB64url(a.publicKey).length).toBe(65)
    const { endpoint } = await subscribe(ADMIN)
    const test = await json<{ sent: number }>(await admin("/v1/push/test", "POST"))
    expect(test.sent).toBeGreaterThanOrEqual(1)
    const mine = received.find((r) => r.endpoint === endpoint)
    expect(mine?.headers.authorization).toMatch(
      new RegExp(`^vapid t=[^.]+\\.[^.]+\\.[^,]+, k=${a.publicKey}$`),
    )
    expect(mine?.headers["content-encoding"]).toBe("aes128gcm")
    expect(mine?.headers.ttl).toBe("86400")
    expect((await notifications()).find((n) => n.endpoint === endpoint)).toMatchObject({
      type: "test",
      body: "Notifications work.",
    })
  })

  it("tells the people who read a mailbox about new mail, as they asked", async () => {
    const { box } = await setup()
    // A reader of this mailbox only, and a key that can't read it.
    const reader = await createKey("secret", ["read"])
    await admin(`/v1/mailboxes/${box.id}/members`, "PUT", {
      members: [{ apiKeyId: reader.apiKey.id, role: "viewer" }],
    })
    const outsider = await createKey("secret", ["read"])
    const readerSub = await subscribe(reader.key, "Reader's laptop")
    const outsiderSub = await subscribe(outsider.key)
    await receive(box.address, "Refund for order #42")
    const got = await notifications()
    expect(got.find((n) => n.endpoint === readerSub.endpoint)).toMatchObject({
      type: "mail",
      title: "Ada Lovelace",
      body: "Refund for order #42",
      mailboxId: box.id,
    })
    expect(got.find((n) => n.endpoint === outsiderSub.endpoint)).toBeUndefined()

    // Content hidden, then the mailbox turned off.
    received.length = 0
    await call("/v1/push/preferences", {
      method: "PUT",
      key: reader.key,
      json: { mailboxes: [], alerts: false, hideContent: true },
    })
    await receive(box.address, "Second message")
    expect((await notifications()).find((n) => n.endpoint === readerSub.endpoint)).toMatchObject({
      title: "New mail",
      body: "Open Mailyard to read it.",
    })
    received.length = 0
    await call("/v1/push/preferences", {
      method: "PUT",
      key: reader.key,
      json: { mailboxes: [{ mailboxId: box.id, notify: "off" }], alerts: false, hideContent: false },
    })
    await receive(box.address, "Third message")
    expect(received.find((r) => r.endpoint === readerSub.endpoint)).toBeUndefined()
  })

  it("tells someone a conversation was handed to them, even when they only want assigned mail", async () => {
    const { box } = await setup()
    const agent = await createKey("secret", ["read", "send"])
    await admin(`/v1/mailboxes/${box.id}/members`, "PUT", {
      members: [{ apiKeyId: agent.apiKey.id, role: "member" }],
    })
    const sub = await subscribe(agent.key)
    await call("/v1/push/preferences", {
      method: "PUT",
      key: agent.key,
      json: { mailboxes: [{ mailboxId: box.id, notify: "assigned" }], alerts: false, hideContent: false },
    })
    await receive(box.address, "Unassigned question")
    expect(received.find((r) => r.endpoint === sub.endpoint)).toBeUndefined()
    const thread = (
      await json<{ threads: Array<{ id: string }> }>(await admin(`/v1/mailboxes/${box.id}/threads`))
    ).threads[0]
    await admin(`/v1/mailboxes/${box.id}/threads/bulk`, "POST", {
      threadIds: [thread?.id],
      action: "assign",
      assignee: agent.apiKey.id,
    })
    expect((await notifications()).find((n) => n.endpoint === sub.endpoint)).toMatchObject({
      type: "assigned",
      title: "Assigned to you",
      body: "Unassigned question",
      threadId: thread?.id,
      // The app's own address for a conversation (web/src/routes/_app/mail/$mailboxId/threads.$threadId.tsx).
      url: `/mail/${box.id}/threads/${thread?.id}`,
    })
  })

  it("sends an alert's notification to the alerts drawer", async () => {
    const { endpoint } = await subscribe(ADMIN)
    await runtimeFor(env).runPromise(
      notifyAlertPush({ key: "test", severity: "critical", title: "Bounces are rising" }),
    )
    expect((await notifications()).find((n) => n.endpoint === endpoint)).toMatchObject({
      type: "alert",
      body: "Bounces are rising",
      url: "/?alerts=open",
    })
  })

  it("drops a subscription the push service says is gone, and lets an owner remove only their own", async () => {
    const mine = await createKey("secret", ["read"])
    const theirs = await createKey("secret", ["read"])
    const a = await subscribe(mine.key)
    const b = await subscribe(theirs.key)
    expect((await call(`/v1/push/subscriptions/${b.id}`, { method: "DELETE", key: mine.key })).status).toBe(
      404,
    )
    const listed = await json<{ subscriptions: Array<{ id: string; service: string; device: string }> }>(
      await call("/v1/push/subscriptions", { key: mine.key }),
    )
    expect(listed.subscriptions).toEqual([
      expect.objectContaining({ id: a.id, service: "push.test", device: "Test browser" }),
    ])
    status = 410
    await env.DB.prepare("update push_subscriptions set created_at = ? where id = ?")
      .bind(Date.now() - 3_600_000, a.id)
      .run()
    expect(await json(await call("/v1/push/test", { method: "POST", key: mine.key }))).toMatchObject({
      gone: 1,
    })
    expect(
      (await json<{ subscriptions: unknown[] }>(await call("/v1/push/subscriptions", { key: mine.key })))
        .subscriptions,
    ).toEqual([])
    expect(
      (
        await call("/v1/push/subscriptions", {
          method: "POST",
          key: mine.key,
          json: { endpoint: "http://insecure.example/x", keys: { p256dh: "x", auth: "y" } },
        })
      ).status,
    ).toBe(400)
  })

  it("stops with the session it belongs to, however that session ends", async () => {
    const { key } = await createKey("secret", ["read", "send"])
    const signIn = async () => {
      const res = await call("/v1/session", {
        method: "POST",
        json: { key },
        headers: { origin: "https://mailyard.test" },
      })
      const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] as string
      const as = (path: string, method = "GET", body?: unknown) =>
        call(path, {
          method,
          headers: { cookie, origin: "https://mailyard.test" },
          ...(body !== undefined ? { json: body } : {}),
        })
      const me = await json<{ session: { id: string } }>(await as("/v1/me"))
      return { as, id: me.session.id }
    }
    const add = async (
      who: Awaited<ReturnType<typeof signIn>>,
      endpoint = `https://push.test/send/${uid()}`,
    ) => {
      const sub = await subscriber()
      const res = await who.as("/v1/push/subscriptions", "POST", {
        endpoint,
        keys: { p256dh: sub.p256dh, auth: sub.authB64 },
        device: who.id,
      })
      expect(res.status).toBe(200)
      return endpoint
    }
    const [laptop, phone, tablet, desk] = [await signIn(), await signIn(), await signIn(), await signIn()]
    await add(laptop)
    const moved = await add(phone)
    await add(tablet)
    await add(desk)
    await subscribe(key, "no session")
    const left = async () =>
      (
        await json<{ subscriptions: Array<{ device: string }> }>(await laptop.as("/v1/push/subscriptions"))
      ).subscriptions
        .map((s) => s.device)
        .sort()

    // The phone's browser signs in again: its subscription follows the new session.
    const again = await signIn()
    await add(again, moved)
    expect((await laptop.as(`/v1/sessions/${phone.id}`, "DELETE")).status).toBeLessThan(300)
    expect(await left()).toEqual([laptop.id, tablet.id, desk.id, again.id, "no session"].sort())

    await laptop.as(`/v1/sessions/${again.id}`, "DELETE")
    expect(await left()).toEqual([laptop.id, tablet.id, desk.id, "no session"].sort())
    await tablet.as("/v1/session", "DELETE")
    expect(await left()).toEqual([laptop.id, desk.id, "no session"].sort())
    await laptop.as("/v1/sessions", "DELETE")
    expect(await left()).toEqual([laptop.id, "no session"].sort())

    // One that only expired keeps its notifications.
    await env.DB.prepare("update sessions set expires_at = 1 where id = ?").bind(laptop.id).run()
    await runtimeFor(env).runPromise(stopEndedPush())
    const kept = await env.DB.prepare("select count(*) n from push_subscriptions where session_id = ?")
      .bind(laptop.id)
      .first<{ n: number }>()
    expect(kept?.n).toBe(1)
  })

  it("tries a brand-new subscription again when the push service doesn't know it yet", async () => {
    const reader = await createKey("secret", ["read"])
    const { id, endpoint } = await subscribe(reader.key)
    status = 410
    const sending = call("/v1/push/test", { method: "POST", key: reader.key })
    await expect.poll(() => received.filter((r) => r.endpoint === endpoint).length, { timeout: 5000 }).toBe(1)
    status = 201
    expect(await json(await sending)).toEqual({ sent: 1, failed: 0, gone: 0 })
    // Still unknown after that: a failure to count, not a reason to forget it.
    status = 410
    expect(await json(await call("/v1/push/test", { method: "POST", key: reader.key }))).toEqual({
      sent: 0,
      failed: 1,
      gone: 0,
    })
    expect(
      (await json<{ subscriptions: unknown[] }>(await call("/v1/push/subscriptions", { key: reader.key })))
        .subscriptions,
    ).toEqual([expect.objectContaining({ id })])
  }, 30_000)

  it("makes new keys when the stored ones were sealed with a signing key that's gone", async () => {
    const reader = await createKey("secret", ["read"])
    await subscribe(reader.key)
    const before = (await json<{ publicKey: string }>(await admin("/v1/push/vapid-key"))).publicKey
    // As a reinstall onto kept data leaves it: the row is there, its private half unreadable.
    const other = await SecretBox.pipe(
      Effect.flatMap((box) => box.seal("{}")),
      Effect.provide(
        SecretBox.layer.pipe(
          Layer.provide(Layer.succeed(Bindings, { ...env, WEBHOOK_SIGNING_KEY: "older" })),
        ),
      ),
      Effect.runPromise,
    )
    await env.DB.prepare("update settings set value = ? where key = 'vapid'")
      .bind(JSON.stringify({ publicKey: before, sealedPrivate: other }))
      .run()
    resetVapidCache()
    const after = await admin("/v1/push/vapid-key")
    expect(after.status).toBe(200)
    const { publicKey } = await json<{ publicKey: string }>(after)
    expect(publicKey).not.toBe(before)
    resetVapidCache()
    expect((await json<{ publicKey: string }>(await admin("/v1/push/vapid-key"))).publicKey).toBe(publicKey)
    // Subscriptions made for the old key would only be refused.
    expect(
      (await json<{ subscriptions: unknown[] }>(await call("/v1/push/subscriptions", { key: reader.key })))
        .subscriptions,
    ).toEqual([])
    const { endpoint } = await subscribe(reader.key)
    await call("/v1/push/test", { method: "POST", key: reader.key })
    expect((await notifications()).find((n) => n.endpoint === endpoint)).toMatchObject({ type: "test" })
  })
})
