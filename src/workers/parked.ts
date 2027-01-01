import * as Effect from "effect/Effect"
import { Bindings, type Env } from "../Bindings.ts"

/**
 * Queue messages that ran out of retries, set aside in R2 so they outlive the queue's four days. The
 * hourly cron queues them again once the database saves (src/workers/scheduled.ts). Handling one twice
 * is safe: their consumers are idempotent, as at-least-once delivery already asks of them.
 */

const PREFIX = "parked/"
/** How many each queue gets back an hour. A batch goes to the queue before its objects are deleted. */
const PER_RUN = 1000
const BATCH = 100
/** A delivery event that still can't be applied after this long never will be. Mail is never dropped. */
const EVENT_TTL = 14 * 24 * 3_600_000
/** Entering an automation this long after what triggered it would be worse than not entering. */
const TRIGGER_TTL = 3 * 24 * 3_600_000

const queuesOf = (env: Env): Record<string, Queue<unknown>> => ({
  "mailyard-inbound": env.INBOUND_QUEUE as Queue<unknown>,
  "mailyard-email-events": env.EMAIL_EVENTS_QUEUE,
  "mailyard-automation-triggers": env.AUTOMATION_QUEUE as Queue<unknown>,
})

const eventTime = (body: unknown) => {
  const at = (body as { metadata?: { eventTimestamp?: unknown } } | null)?.metadata?.eventTimestamp
  return typeof at === "string" ? Date.parse(at) : Number.NaN
}
const triggerTime = (body: unknown) => Number((body as { at?: unknown } | null)?.at ?? Number.NaN)

/** Whether a message is too old to be worth queueing again. Inbound mail never is. */
const expired = (queue: string, body: unknown, now: number) =>
  (queue === "mailyard-email-events" && now - eventTime(body) > EVENT_TTL) ||
  (queue === "mailyard-automation-triggers" && now - triggerTime(body) > TRIGGER_TTL)

/** Sets one dead-lettered message aside, and acks it once it's safely stored. */
export const park = (queue: string, message: Message<unknown>, now = Date.now()) =>
  Effect.gen(function* () {
    const { STORE } = yield* Bindings
    if (expired(queue, message.body, now)) {
      yield* Effect.logError(`parked: dropping a message from ${queue} that never applied`, message.id)
      return message.ack()
    }
    yield* Effect.tryPromise(() =>
      STORE.put(`${PREFIX}${queue}/${message.id}.json`, JSON.stringify(message.body), {
        httpMetadata: { contentType: "application/json" },
      }),
    )
    yield* Effect.logError(`parked: a message from ${queue} ran out of retries and is set aside`, message.id)
    message.ack()
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logError(`parked: could not set aside a message from ${queue}`, cause).pipe(
        Effect.andThen(Effect.sync(() => message.retry({ delaySeconds: 3600 }))),
      ),
    ),
  )

/** Puts set-aside messages back on their queues. Returns how many. */
export const replayParked = Effect.fn("parked.replay")(function* () {
  const env = yield* Bindings
  let replayed = 0
  for (const [queue, producer] of Object.entries(queuesOf(env))) {
    const page = yield* Effect.tryPromise(() =>
      env.STORE.list({ prefix: `${PREFIX}${queue}/`, limit: PER_RUN }),
    )
    for (let i = 0; i < page.objects.length; i += BATCH) {
      const keys = page.objects.slice(i, i + BATCH).map((o) => o.key)
      yield* Effect.tryPromise(async () => {
        const bodies = await Promise.all(keys.map(async (k) => (await env.STORE.get(k))?.json<unknown>()))
        const messages = bodies.filter((b) => b !== undefined).map((body) => ({ body }))
        if (messages.length > 0) await producer.sendBatch(messages)
        await env.STORE.delete(keys)
        replayed += messages.length
      })
    }
  }
  return replayed
})
