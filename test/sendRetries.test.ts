import { env } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import * as outbox from "../src/domain/outbox.ts"
import { QuotaExceeded, SendDeferred, Sender } from "../src/kit/Sender.ts"
import { SEND_UNCONFIRMED } from "../src/mailbox/types.ts"
import { SendQueue } from "../src/services/SendQueue.ts"
import { runtimeFor } from "../src/workers/inbound.ts"

/**
 * What becomes of a send that didn't go at once: it outlasts the daily quota, no two jobs send it, one
 * whose job was lost is picked up again, and one nobody can vouch for is closed instead of sent twice.
 */
const HOUR = 3_600_000
const run = runtimeFor(env)
const uid = () => crypto.randomUUID().slice(0, 8)

type Seed = {
  status?: string
  attempts?: number
  next?: number | null
  age?: number
  updated?: number | null
  cf?: string | null
  stream?: string
  copy?: boolean
}
const seed = async (s: Seed = {}) => {
  const id = `rt-${uid()}`
  const to = `${uid()}@example.net`
  const now = Date.now()
  if (s.copy !== false)
    await env.STORE.put(
      `out/${id}.json`,
      JSON.stringify({
        from: { email: "hello@mailyard.test" },
        to: [{ email: to }],
        subject: "Later",
        html: "<p>later</p>",
        text: "later",
      }),
    )
  await env.DB.prepare(
    "insert into messages_out (id, stream, recipient, sender, subject, status, attempts, next_attempt_at, created_at, updated_at, cf_message_id, rendered_key) values (?, ?, ?, 'hello@mailyard.test', 'Later', ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      id,
      s.stream ?? "transactional",
      to,
      s.status ?? "deferred",
      s.attempts ?? 1,
      s.next === undefined ? now : s.next,
      now - (s.age ?? 0),
      s.updated === undefined ? now - (s.age ?? 0) : s.updated,
      s.cf ?? null,
      `out/${id}.json`,
    )
    .run()
  await env.DB.prepare(
    "insert into message_recipients (message_id, recipient, kind, status, at) values (?, ?, 'to', 'deferred', 1)",
  )
    .bind(id, to)
    .run()
  return id
}
const row = (id: string) =>
  env.DB.prepare(
    "select m.status, m.attempts, m.error, m.next_attempt_at as next, r.status as recipient from messages_out m join message_recipients r on r.message_id = m.id where m.id = ?",
  )
    .bind(id)
    .first<{
      status: string
      attempts: number
      error: string | null
      next: number | null
      recipient: string
    }>()

const quota = Sender.of({ send: () => Effect.fail(new QuotaExceeded({ message: "daily limit" })) })
const flaky = Sender.of({ send: () => Effect.fail(new SendDeferred({ code: "E_RATE", message: "later" })) })
/** Counts what it accepts, slowly enough for two jobs to overlap. */
const counting = () => {
  const sent = { n: 0 }
  const sender = Sender.of({
    send: () =>
      Effect.gen(function* () {
        sent.n++
        yield* Effect.sleep("50 millis")
        return { messageId: `cf-${uid()}` }
      }),
  })
  return { sent, sender }
}
const retry = (id: string, sender?: typeof quota) =>
  run.runPromise(
    sender ? outbox.retryDeferred(id).pipe(Effect.provideService(Sender, sender)) : outbox.retryDeferred(id),
  )
const sweep = async () => {
  const queued: string[] = []
  const result = await run.runPromise(
    outbox
      .sweepStrandedSends()
      .pipe(
        Effect.provideService(
          SendQueue,
          SendQueue.of({ enqueue: (job) => Effect.sync(() => void queued.push(job.messageId)) }),
        ),
      ),
  )
  return { queued, ...result }
}

describe("waiting for the daily quota", () => {
  it("is still trying after more hours than the quota takes to come back", async () => {
    const id = await seed({ attempts: 7, age: 20 * HOUR })
    expect(await retry(id, quota)).toBe("deferred")
    const after = await row(id)
    expect(after).toMatchObject({ status: "deferred", attempts: 7 })
    expect(after?.next).toBeGreaterThan(Date.now() + HOUR / 2)
    expect(await retry(id)).toBe("sent")
    expect(await row(id)).toMatchObject({ status: "sent", recipient: "sent" })
  })

  it("gives up after three days, and says so for the recipient too", async () => {
    const id = await seed({ age: 73 * HOUR })
    expect(await retry(id, quota)).toBe("failed")
    expect(await row(id)).toMatchObject({ status: "failed", next: null, recipient: "failed" })
  })

  it("doesn't keep a stale sign-in link waiting that long", async () => {
    const id = await seed({ stream: "system", age: 21 * HOUR })
    expect(await retry(id, quota)).toBe("failed")
  })

  it("still limits the tries at anything else", async () => {
    const id = await seed({ attempts: 7 })
    expect(await retry(id, flaky)).toBe("failed")
    expect(await row(id)).toMatchObject({ status: "failed", attempts: 8, recipient: "failed" })
  })
})

describe("one send per message", () => {
  it("is sent once when two jobs for it run together", async () => {
    const id = await seed()
    const { sent, sender } = counting()
    const outcomes = await Promise.all([retry(id, sender), retry(id, sender)])
    expect(outcomes.sort()).toEqual(["sent", "skipped"])
    expect(sent.n).toBe(1)
  })

  it("fails a message whose stored copy is gone, instead of trying for ever", async () => {
    const id = await seed({ copy: false })
    expect(await retry(id)).toBe("failed")
    expect((await row(id))?.error).toContain("missing from storage")
  })
})

describe("the hourly sweep", () => {
  it("queues a deferred message again when its job was lost, once", async () => {
    const lost = await seed({ next: Date.now() - 2 * HOUR })
    const waiting = await seed({ next: Date.now() + HOUR / 2 })
    const first = await sweep()
    expect(first.queued).toContain(lost)
    expect(first.queued).not.toContain(waiting)
    expect((await sweep()).queued).not.toContain(lost)
    expect(await retry(lost)).toBe("sent")
  })

  it("closes a send whose run died, and never sends it again", async () => {
    const first = await seed({ status: "queued", next: null, attempts: 0, age: 2 * HOUR })
    const held = await seed({ next: null, age: 5 * HOUR, updated: Date.now() - 2 * HOUR })
    const running = await seed({ next: null, age: 5 * HOUR, updated: Date.now() - 60_000 })
    const accepted = await seed({ next: null, age: 5 * HOUR, cf: `cf-${uid()}` })
    const { queued } = await sweep()
    for (const id of [first, held]) {
      expect(await row(id)).toMatchObject({ status: "failed", error: SEND_UNCONFIRMED })
      expect(queued).not.toContain(id)
      expect(await retry(id)).toBe("skipped")
    }
    expect((await row(running))?.status).toBe("deferred")
    expect((await row(accepted))?.status).toBe("deferred")
  })

  it("reads only the open sends, however long the log is", async () => {
    const plan = await env.DB.prepare(
      "explain query plan select id from messages_out where cf_message_id is null and status in ('queued', 'deferred') and status = 'deferred' and next_attempt_at < ? order by next_attempt_at limit 200",
    )
      .bind(Date.now())
      .all<{ detail: string }>()
    expect(plan.results.map((r) => r.detail).join()).toContain("messages_out_open")
  })
})
