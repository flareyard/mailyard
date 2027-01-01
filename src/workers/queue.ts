import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { AutomationTriggerJob, handleTrigger } from "../automations/runs.ts"
import type { Env } from "../Bindings.ts"
import { applyEvent, EmailSendingEvent } from "../domain/deliveryEvents.ts"
import { retryDeferred } from "../domain/outbox.ts"
import { deliver, WebhookJob } from "../domain/webhooks.ts"
import { InboundJob, ingest } from "../inbound/pipeline.ts"
import type { appLayer } from "../layers.ts"
import { dispatchDraft, MailboxSendJob } from "../mail/send.ts"
import { SendJob } from "../services/SendQueue.ts"
import { runtimeFor } from "./inbound.ts"
import { park } from "./parked.ts"

type AppServices = Layer.Success<ReturnType<typeof appLayer>>

/** Queue names, as in wrangler.jsonc (and, later, alchemy.run.ts). */
export const SEND_QUEUE = "mailyard-send"
export const EMAIL_EVENTS_QUEUE = "mailyard-email-events"
export const WEBHOOK_QUEUE = "mailyard-webhooks"
export const INBOUND_QUEUE = "mailyard-inbound"
export const MAILBOX_SEND_QUEUE = "mailyard-mailbox-send"
export const AUTOMATION_QUEUE = "mailyard-automation-triggers"

/** Every queue this Worker consumes; test/queues.test.ts checks wrangler.jsonc binds a consumer for each. */
export const CONSUMED_QUEUES = [
  SEND_QUEUE,
  EMAIL_EVENTS_QUEUE,
  WEBHOOK_QUEUE,
  INBOUND_QUEUE,
  MAILBOX_SEND_QUEUE,
  AUTOMATION_QUEUE,
] as const

/**
 * The dead-letter queues this Worker reads. A dead-letter queue drops its messages after four days, and
 * these hold what exists nowhere else: who a stored message was for, how a sent one fared, and who should
 * enter an automation. Their messages are set aside in R2 (src/workers/parked.ts) and queued again by the
 * hourly cron.
 */
export const PARKED_QUEUES = {
  [`${INBOUND_QUEUE}-dlq`]: INBOUND_QUEUE,
  [`${EMAIL_EVENTS_QUEUE}-dlq`]: EMAIL_EVENTS_QUEUE,
  [`${AUTOMATION_QUEUE}-dlq`]: AUTOMATION_QUEUE,
} as const

/**
 * The dead-letter queues nothing reads, and what brings their work back instead. Their messages only name
 * a record, and the record is what gets swept: replaying the message too would be a second way to send.
 */
export const SWEPT_QUEUES = {
  [`${SEND_QUEUE}-dlq`]: "sweepStrandedSends, hourly (src/domain/outbox.ts)",
  [`${WEBHOOK_QUEUE}-dlq`]: "sweepStrandedDeliveries, hourly (src/domain/webhooks.ts)",
  [`${MAILBOX_SEND_QUEUE}-dlq`]: "the mailbox's own `handoff` schedule (src/mailbox/store.ts)",
} as const

/** 1 minute, doubling to 6 hours: ten tries take about 14 hours, so an outage isn't over in ten minutes. */
export const slowRetry = (attempts: number) => Math.min(60 * 2 ** Math.max(attempts - 1, 0), 6 * 3600)

const handle = <T, A>(
  message: Message<unknown>,
  decoded: Option.Option<T>,
  label: string,
  run: (body: T) => Effect.Effect<A, unknown, AppServices>,
  delay: (attempts: number) => number = () => 60,
) =>
  Effect.gen(function* () {
    if (Option.isNone(decoded)) {
      yield* Effect.logError(`${label}: dropping a malformed message`, message.body)
      return message.ack()
    }
    const exit = yield* Effect.exit(run(decoded.value))
    if (exit._tag === "Success") {
      yield* Effect.logInfo(`${label}: ${String(exit.value)}`)
      return message.ack()
    }
    yield* Effect.logError(`${label}: failed, will retry`, exit.cause)
    return message.retry({ delaySeconds: delay(message.attempts) })
  })

/**
 * One consumer for every queue. A message is acked when handled (or when it can never be handled:
 * malformed), and retried when something unexpected broke: after a minute, or more and more slowly for
 * inbound mail and delivery events.
 */
export const handleQueue = async (batch: MessageBatch<unknown>, env: Env) => {
  const runtime = runtimeFor(env)
  const program = Effect.forEach(
    batch.messages,
    (message) => {
      // First: a dead-letter queue's name also starts with its own queue's.
      const parkedFrom = (PARKED_QUEUES as Record<string, string | undefined>)[batch.queue]
      if (parkedFrom) return park(parkedFrom, message)
      if (batch.queue === SEND_QUEUE || batch.queue.startsWith(`${SEND_QUEUE}-`)) {
        return handle(message, Schema.decodeUnknownOption(SendJob)(message.body), "send queue", (job) =>
          retryDeferred(job.messageId),
        )
      }
      if (batch.queue === EMAIL_EVENTS_QUEUE || batch.queue.startsWith(`${EMAIL_EVENTS_QUEUE}-`)) {
        return handle(
          message,
          Schema.decodeUnknownOption(EmailSendingEvent)(message.body),
          "email events",
          (event) => applyEvent(event),
          slowRetry,
        )
      }
      if (batch.queue === WEBHOOK_QUEUE || batch.queue.startsWith(`${WEBHOOK_QUEUE}-`)) {
        return handle(message, Schema.decodeUnknownOption(WebhookJob)(message.body), "webhooks", (job) =>
          deliver(job.deliveryId),
        )
      }
      if (batch.queue === INBOUND_QUEUE || batch.queue.startsWith(`${INBOUND_QUEUE}-`)) {
        return handle(
          message,
          Schema.decodeUnknownOption(InboundJob)(message.body),
          "inbound",
          (job) => ingest(job).pipe(Effect.map((o) => `${o.outcome} ${o.id}`)),
          slowRetry,
        )
      }
      if (batch.queue === MAILBOX_SEND_QUEUE || batch.queue.startsWith(`${MAILBOX_SEND_QUEUE}-`)) {
        return handle(
          message,
          Schema.decodeUnknownOption(MailboxSendJob)(message.body),
          "mailbox send",
          (job) => dispatchDraft(job).pipe(Effect.map((outcome) => `${outcome} ${job.draftId}`)),
        )
      }
      if (batch.queue === AUTOMATION_QUEUE || batch.queue.startsWith(`${AUTOMATION_QUEUE}-`)) {
        return handle(
          message,
          Schema.decodeUnknownOption(AutomationTriggerJob)(message.body),
          "automations",
          (job) => handleTrigger(job),
        )
      }
      return Effect.logError(`queue ${batch.queue} has no consumer here`).pipe(Effect.as(message.retry()))
    },
    { discard: true },
  )
  await runtime.runPromise(program)
}
