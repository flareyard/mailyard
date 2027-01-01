import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test"
import { env } from "cloudflare:workers"
import type * as Effect from "effect/Effect"
import { beforeEach, describe, expect, it } from "vitest"
import type { Env } from "../src/Bindings.ts"
import { sweepAlerts } from "../src/domain/alertSweep.ts"
import { CONTACTS_KEY, TROUBLE_KEY, watchStorage } from "../src/domain/storageWatch.ts"
import type { InboundJob } from "../src/inbound/pipeline.ts"
import { localMailKey } from "../src/layers.ts"
import { handleEmail, runtimeFor } from "../src/workers/inbound.ts"
import { park, replayParked } from "../src/workers/parked.ts"
import { handleQueue, slowRetry } from "../src/workers/queue.ts"
import { ADMIN, call, json } from "./helpers.ts"
import { deepMessage, simpleMessage } from "./inbound/messages.ts"

/**
 * A full D1 account: every read answers, every write is refused (seen live from 2026-11-13). Mail must
 * survive it, the health check must say so, and someone must hear without the database's help.
 */
const FULL = "D1_ERROR: Your account has exceeded D1's maximum account storage limit"
const uid = () => crypto.randomUUID().slice(0, 8)
// biome-ignore lint/suspicious/noExplicitAny: the app's services, provided by the runtime.
const run = <A, E>(bindings: Env, effect: Effect.Effect<A, E, any>) =>
  runtimeFor(bindings).runPromise(effect as never) as Promise<A>

const refuse = () => Promise.reject(new Error(FULL))
const refusing = () => {
  const statement: Record<string, unknown> = { run: refuse, all: refuse, first: refuse, raw: refuse }
  statement.bind = () => statement
  return statement
}
/** The bindings with a database that fails the way `mode` says. */
const outage = (mode: "read-only" | "down" = "read-only") => {
  const queued: Array<InboundJob> = []
  const bindings = {
    ...env,
    DB: {
      prepare: (sql: string) =>
        mode === "down" || /^\s*(insert|update|delete|replace)/i.test(sql) ? refusing() : env.DB.prepare(sql),
      batch: refuse,
    },
    INBOUND_QUEUE: { send: async (job: InboundJob) => void queued.push(job) },
  } as unknown as Env
  return { bindings, queued }
}

const email = async (raw: Uint8Array, to: string, bindings: Env) => {
  let rejected: string | null = null
  const outcome = await handleEmail(
    {
      from: "ann@example.org",
      to,
      headers: new Headers(),
      raw: new Blob([raw]).stream(),
      rawSize: raw.byteLength,
      setReject: (reason: string) => {
        rejected = reason
      },
    } as unknown as ForwardableEmailMessage,
    bindings,
  )
  return { outcome, rejected: rejected as string | null }
}

const setup = async () => {
  const name = `d-${uid()}.test`
  const domainId = `dom_${crypto.randomUUID()}`
  await env.DB.prepare("insert into domains (id, name, catch_all) values (?, ?, 'bounce')")
    .bind(domainId, name)
    .run()
  return { name, domainId }
}
const mailbox = async (d: { name: string; domainId: string }, local: string) => {
  const id = `mbx_${crypto.randomUUID()}`
  await env.DB.prepare("insert into mailboxes (id, address, domain_id, kind) values (?, ?, ?, 'user')")
    .bind(id, `${local}@${d.name}`, d.domainId)
    .run()
  return id
}
const rowFor = (to: string) =>
  env.DB.prepare("select id, status, error from inbound_messages where envelope_to = ?")
    .bind(to)
    .first<{ id: string; status: string; error: string | null }>()
const openAlert = (key: string) =>
  env.DB.prepare("select * from alerts where key = ? and resolved_at is null")
    .bind(key)
    .first<Record<string, unknown>>()
const mailTo = async (address: string) =>
  (await env.STORE.get(localMailKey(address)))?.json<{ subject: string; text: string }>()

const consume = async (queue: string, bodies: ReadonlyArray<unknown>, attempts = 1, bindings: Env = env) => {
  const batch = createMessageBatch(
    queue,
    bodies.map((body) => ({ id: crypto.randomUUID(), timestamp: new Date(), attempts, body })),
  )
  const ctx = createExecutionContext()
  await handleQueue(batch as never, bindings)
  return getQueueResult(batch, ctx)
}
const parked = async () => (await env.STORE.list({ prefix: "parked/" })).objects.map((o) => o.key)

beforeEach(async () => {
  await env.STORE.delete([TROUBLE_KEY, CONTACTS_KEY, ...(await parked())])
  await env.DB.prepare("update alerts set resolved_at = 1 where resolved_at is null").run()
  await env.DB.prepare("delete from inbound_messages").run()
})

describe("mail that arrives while the database refuses writes", () => {
  it("is accepted, outlives its queue, and is filed once writes work again", async () => {
    const d = await setup()
    const box = await mailbox(d, "ada")
    const { bindings, queued } = outage()
    const arrived = await email(simpleMessage({ subject: "During the outage" }), `ada@${d.name}`, bindings)
    expect(arrived.rejected).toBeNull()
    expect(arrived.outcome).toMatchObject({ outcome: "queued", id: null })
    expect(queued).toHaveLength(1)

    // Every retry fails too, more and more slowly.
    expect((await consume("mailyard-inbound", queued, 1, bindings)).retryMessages).toHaveLength(1)
    expect([1, 2, 3, 10].map(slowRetry)).toEqual([60, 120, 240, 6 * 3600])

    // The dead-letter queue sets it aside: it isn't run as mail, and it isn't lost.
    const dead = await consume("mailyard-inbound-dlq", queued, 1, bindings)
    expect(dead.explicitAcks).toHaveLength(1)
    expect(await parked()).toHaveLength(1)
    expect(await rowFor(`ada@${d.name}`)).toBeNull()

    const back: Array<InboundJob> = []
    const recovered = {
      ...env,
      INBOUND_QUEUE: {
        sendBatch: async (m: Array<{ body: InboundJob }>) => void back.push(...m.map((x) => x.body)),
      },
    } as unknown as Env
    expect(await run(recovered, replayParked())).toBe(1)
    expect(await parked()).toEqual([])
    expect(back).toEqual(queued)
    await consume("mailyard-inbound", back)
    expect(await rowFor(`ada@${d.name}`)).toMatchObject({ status: "filed" })
    expect(await env.MAILBOX.get(env.MAILBOX.idFromName(box)).count()).toBe(1)
  })

  it("keeps what is set aside when the queue won't take it back", async () => {
    await consume("mailyard-inbound-dlq", [{ sha256: "x" }])
    const broken = {
      ...env,
      INBOUND_QUEUE: { sendBatch: () => Promise.reject(new Error("queue down")) },
    } as unknown as Env
    await expect(run(broken, replayParked())).rejects.toThrow()
    expect(await parked()).toHaveLength(1)
  })

  it("sets delivery events aside too, but not ones too old to matter", async () => {
    const event = (at: number) => ({ metadata: { eventTimestamp: new Date(at).toISOString() } })
    const result = await consume("mailyard-email-events-dlq", [
      event(Date.now()),
      event(Date.now() - 20 * 86_400_000),
    ])
    expect(result.explicitAcks).toHaveLength(2)
    expect(await parked()).toEqual([expect.stringMatching(/^parked\/mailyard-email-events\//)])
  })

  it("sets automation triggers aside, and lets go of ones three days old", async () => {
    const job = (at: number) => ({ kind: "created", contactId: "con_x", at })
    const now = Date.now()
    await consume("mailyard-automation-triggers-dlq", [job(now), job(now - 4 * 86_400_000)])
    expect(await parked()).toEqual([expect.stringMatching(/^parked\/mailyard-automation-triggers\//)])
    const back: Array<unknown> = []
    const bindings = {
      ...env,
      AUTOMATION_QUEUE: { sendBatch: async (m: Array<{ body: unknown }>) => void back.push(...m) },
    } as unknown as Env
    expect(await run(bindings, replayParked())).toBe(1)
    expect(back).toEqual([{ body: job(now) }])
  })

  it("doesn't ack a dead letter it couldn't store", async () => {
    const calls: Array<string> = []
    const message = {
      id: "m1",
      body: {},
      ack: () => calls.push("ack"),
      retry: () => calls.push("retry"),
    } as unknown as Message<unknown>
    const broken = { ...env, STORE: { put: () => Promise.reject(new Error("R2 down")) } } as unknown as Env
    await run(broken, park("mailyard-inbound", message))
    expect(calls).toEqual(["retry"])
  })
})

describe("noticing it", () => {
  it("the health checks say so when the database refuses writes", async () => {
    // A real refusal, through the real API: reads work, and saving the probe row aborts.
    const refuseOn = (event: "insert" | "update") =>
      env.DB.prepare(
        `create trigger refuse_${event} before ${event} on settings when new.key = 'write_probe' begin select raise(abort, 'storage is full'); end`,
      ).run()
    await refuseOn("insert")
    await refuseOn("update")
    try {
      const response = await call("/healthz")
      expect(response.status).toBe(503)
      expect(await json(response)).toMatchObject({ database: "read-only" })
      const health = await json<{ status: string; checks: Array<Record<string, string>> }>(
        await call("/v1/health", { key: ADMIN }),
      )
      expect(health.status).toBe("fail")
      expect(health.checks[0]).toMatchObject({ name: "database", status: "fail" })
      expect(health.checks[0]?.detail).toContain("storage is full")
    } finally {
      await env.DB.batch([
        env.DB.prepare("drop trigger refuse_insert"),
        env.DB.prepare("drop trigger refuse_update"),
      ])
    }
  })

  it("the hourly sweep says it failed instead of ok", async () => {
    const report = await run(outage().bindings, sweepAlerts())
    expect(report[0]).toBe("storage failed")
    expect(report.join(" ")).not.toContain("domains ok")
  })

  it("emails the owner once a day without the database, then says when it's over", async () => {
    const owner = `owner-${uid()}@example.org`
    await call("/v1/settings/alerts", {
      method: "PUT",
      key: ADMIN,
      json: { channels: [], defaultEmail: owner },
    })
    const t0 = Date.UTC(2026, 10, 13, 15)
    const hour = 3_600_000
    expect(await run(env, watchStorage(t0))).toBe("ok")

    const { bindings } = outage()
    expect(await run(bindings, watchStorage(t0 + hour))).toBe("failing")
    const mail = await mailTo(owner)
    expect(mail?.subject).toBe("[critical] Mailyard can't save anything")
    expect(mail?.text).toContain("maximum account storage limit")

    await env.STORE.delete(localMailKey(owner))
    await run(bindings, watchStorage(t0 + 2 * hour))
    expect(await mailTo(owner)).toBeUndefined()
    // Even when it can't be read, the address is known from before.
    await run(outage("down").bindings, watchStorage(t0 + 26 * hour))
    expect((await mailTo(owner))?.text).toContain("Fri, 13 Nov 2026 16:00:00 GMT")

    expect(await run(env, watchStorage(t0 + 27 * hour))).toBe("ok")
    expect((await mailTo(owner))?.subject).toBe("Mailyard is saving again")
    expect(await openAlert("storage_failed")).toMatchObject({ kind: "storage_failed" })
    expect(await env.STORE.head(TROUBLE_KEY)).toBeNull()
  })
})

describe("mail nobody can read or claim", () => {
  it("unreadable mail is held at once with an alert, and shows under undelivered", async () => {
    const d = await setup()
    await mailbox(d, "ada")
    const { outcome, rejected } = await email(deepMessage(80), `ada@${d.name}`, env)
    expect(rejected).toBeNull()
    expect(outcome).toMatchObject({ outcome: "held" })
    const row = await rowFor(`ada@${d.name}`)
    expect(row).toMatchObject({ status: "held", error: expect.stringMatching(/^ParseFailed: /) })
    expect(await openAlert("inbound_undelivered")).toMatchObject({ severity: "warning", count: 1 })
    const listed = await json<{ messages: Array<{ id: string }> }>(
      await call("/v1/inbound?status=undelivered", { key: ADMIN }),
    )
    expect(listed.messages.map((m) => m.id)).toEqual([row?.id])
  })

  it("failing mail raises a critical alert after half an hour, and filing it clears the alert", async () => {
    const d = await setup()
    await mailbox(d, "ada")
    const down = {
      ...env,
      MAILBOX: {
        idFromName: (n: string) => env.MAILBOX.idFromName(n),
        get: () => {
          throw new Error("mailbox down")
        },
      },
      INBOUND_QUEUE: { send: async () => {} },
    } as unknown as Env
    await email(simpleMessage({ subject: "Stuck" }), `ada@${d.name}`, down)
    await run(env, sweepAlerts())
    expect(await openAlert("inbound_undelivered")).toBeNull()
    await run(env, sweepAlerts(Date.now() + 31 * 60_000))
    expect(await openAlert("inbound_undelivered")).toMatchObject({ severity: "critical", count: 1 })

    const row = await rowFor(`ada@${d.name}`)
    await call(`/v1/inbound/${row?.id}/reprocess`, { method: "POST", key: ADMIN })
    expect(await openAlert("inbound_undelivered")).toBeNull()
  })

  it("a late attempt that fails doesn't unmark mail another attempt filed", async () => {
    const d = await setup()
    await mailbox(d, "ada")
    const raw = simpleMessage({ subject: "Overlap" })
    // While this attempt is on its way to the mailbox, another one files the message.
    const racing = {
      ...env,
      MAILBOX: {
        idFromName: (n: string) => env.MAILBOX.idFromName(n),
        get: () => ({
          deliver: async () => {
            await env.DB.prepare("update inbound_messages set status = 'filed' where envelope_to = ?")
              .bind(`ada@${d.name}`)
              .run()
            throw new Error("mailbox overloaded")
          },
        }),
      },
      INBOUND_QUEUE: { send: async () => {} },
    } as unknown as Env
    await email(raw, `ada@${d.name}`, racing)
    expect(await rowFor(`ada@${d.name}`)).toMatchObject({ status: "filed" })
  })

  it("mail refused before its mailbox existed is filed when it's sent again", async () => {
    const d = await setup()
    const raw = simpleMessage({ subject: "Again" })
    expect((await email(raw, `new@${d.name}`, env)).rejected).toContain("No mailbox here")
    expect((await email(raw, `new@${d.name}`, env)).rejected).toContain("No mailbox here")
    await mailbox(d, "new")
    const again = await email(raw, `new@${d.name}`, env)
    expect(again.rejected).toBeNull()
    expect(again.outcome).toMatchObject({ outcome: "filed" })
  })
})
