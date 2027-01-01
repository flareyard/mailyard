import { and, asc, desc, eq, inArray, lt, or, sql } from "drizzle-orm"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { Bindings } from "../Bindings.ts"
import { mailboxes, type WebhookFilter, webhookDeliveries, webhookEndpoints } from "../db/schema.ts"
import { Ids } from "../kit/index.ts"
import { currentRequestId } from "../kit/requestContext.ts"
import { chunksOf, Database } from "../services/Database.ts"
import { clearAlert, raiseAlert } from "./alerts.ts"
import { sampleEventData } from "./webhookSamples.ts"

/**
 * Outbound webhooks, signed per the Standard Webhooks spec (standardwebhooks.com): headers
 * `webhook-id`, `webhook-timestamp` and `webhook-signature: v1,<base64 HMAC-SHA256 of
 * "id.timestamp.body">`, keyed by the endpoint's `whsec_` secret. Receivers can verify with any
 * Standard Webhooks library.
 */

export const WEBHOOK_EVENTS = [
  "message.sent",
  "message.delivered",
  "message.deferred",
  "message.bounced",
  "message.failed",
  "message.rejected",
  "message.complained",
  "email.opened",
  "email.clicked",
  "contact.created",
  "contact.updated",
  "contact.subscribed",
  "contact.unsubscribed",
  "contact.deleted",
  "contact.suppressed",
  "contact.unsuppressed",
  "event.tracked",
  "campaign.paused",
  "campaign.sent",
  "mail.received",
  "mail.rule_matched",
  "approval.pending",
  "approval.approved",
  "approval.rejected",
  "alert.raised",
] as const
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]

/** Deliveries stop after this many attempts and are marked dead (replayable). */
export const MAX_WEBHOOK_ATTEMPTS = 8
/** Exponential from 30 s, capped at 6 h: 30 s, 1 m, 2 m, 4 m, 8 m, 16 m, 32 m. */
export const webhookRetryDelay = (attempt: number) => Math.min(30 * 2 ** (attempt - 1), 6 * 60 * 60)
const TIMEOUT_MS = 10_000

export class WebhookNotFound extends Schema.TaggedError<WebhookNotFound>()("WebhookNotFound", {
  id: Schema.String,
}) {}
export class WebhookInvalid extends Schema.TaggedError<WebhookInvalid>()("WebhookInvalid", {
  message: Schema.String,
}) {}

const enc = new TextEncoder()
const b64 = (bytes: ArrayBuffer | Uint8Array) => {
  let s = ""
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b)
  return btoa(s)
}
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

/** A new endpoint secret: `whsec_` + 32 random bytes, base64. */
export const newSecret = () => `whsec_${b64(crypto.getRandomValues(new Uint8Array(32)))}`

export const sign = async (secret: string, id: string, timestamp: number, body: string) => {
  const key = await crypto.subtle.importKey(
    "raw",
    unb64(secret.replace(/^whsec_/, "")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  return `v1,${b64(await crypto.subtle.sign("HMAC", key, enc.encode(`${id}.${timestamp}.${body}`)))}`
}

/** Encrypts endpoint secrets at rest, keyed by the deploy-time WEBHOOK_SIGNING_KEY. */
export class SecretBox extends Context.Service<
  SecretBox,
  { seal(plain: string): Effect.Effect<string>; open(sealed: string): Effect.Effect<string> }
>()("mailyard/SecretBox") {
  static readonly layer = Layer.effect(
    SecretBox,
    Effect.gen(function* () {
      const { WEBHOOK_SIGNING_KEY } = yield* Bindings
      const keyPromise = (async () => {
        if (!WEBHOOK_SIGNING_KEY) throw new Error("WEBHOOK_SIGNING_KEY is not set")
        const material = await crypto.subtle.digest(
          "SHA-256",
          enc.encode(`mailyard-webhook-secrets:${WEBHOOK_SIGNING_KEY}`),
        )
        return crypto.subtle.importKey("raw", material, "AES-GCM", false, ["encrypt", "decrypt"])
      })()
      return SecretBox.of({
        seal: (plain) =>
          Effect.promise(async () => {
            const iv = crypto.getRandomValues(new Uint8Array(12))
            const cipher = await crypto.subtle.encrypt(
              { name: "AES-GCM", iv },
              await keyPromise,
              enc.encode(plain),
            )
            return `${b64(iv)}.${b64(cipher)}`
          }),
        open: (sealed) =>
          Effect.promise(async () => {
            const [iv, cipher] = sealed.split(".")
            const plain = await crypto.subtle.decrypt(
              { name: "AES-GCM", iv: unb64(iv ?? "") },
              await keyPromise,
              unb64(cipher ?? ""),
            )
            return new TextDecoder().decode(plain)
          }),
      })
    }),
  )
}

export const checkUrl = (url: string) => {
  try {
    const u = new URL(url)
    if (u.protocol !== "https:") return "Webhook URLs must use https."
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.0\.0\.0)/.test(u.hostname))
      return "Webhook URLs can't be private addresses."
    return undefined
  } catch {
    return "Not a valid URL."
  }
}

const checkEvents = (events: ReadonlyArray<string>) => {
  const unknown = events.filter((e) => e !== "*" && !(WEBHOOK_EVENTS as ReadonlyArray<string>).includes(e))
  return unknown.length ? `Unknown event types: ${unknown.join(", ")}.` : undefined
}

export const describeEndpoint = (row: typeof webhookEndpoints.$inferSelect, deadLetters = 0, held = 0) => ({
  id: row.id,
  url: row.url,
  description: row.description,
  // Every stored event was checked against WEBHOOK_EVENTS when the endpoint was saved.
  events: [...row.events] as Array<WebhookEvent | "*">,
  enabled: row.enabled,
  filter: row.filter ?? null,
  paused: row.paused,
  held,
  lastSuccessAt: row.lastSuccessAt,
  lastFailureAt: row.lastFailureAt,
  /** Deliveries that failed for good and wait for a replay (HAL-3416). */
  deadLetters,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** Dead deliveries per endpoint, from the (endpoint, status) index: only dead rows are read. */
const deadLetterCounts = (endpointIds?: ReadonlyArray<string>, status: "dead" | "paused" = "dead") =>
  Effect.gen(function* () {
    const database = yield* Database
    const rows = yield* database.query(`webhooks.count.${status}`, (db) =>
      db
        .select({ endpointId: webhookDeliveries.endpointId, n: sql<number>`count(*)` })
        .from(webhookDeliveries)
        .where(
          and(
            eq(webhookDeliveries.status, status),
            // d1: bounded: callers pass one endpoint, or none for all.
            endpointIds ? inArray(webhookDeliveries.endpointId, [...endpointIds]) : undefined,
          ),
        )
        .groupBy(webhookDeliveries.endpointId)
        .all(),
    )
    return new Map(rows.map((r) => [r.endpointId, r.n]))
  })

const withDeadLetters = (row: typeof webhookEndpoints.$inferSelect) =>
  Effect.gen(function* () {
    const dead = yield* deadLetterCounts([row.id])
    const held = yield* deadLetterCounts([row.id], "paused")
    return describeEndpoint(row, dead.get(row.id) ?? 0, held.get(row.id) ?? 0)
  })

const findEndpoint = Effect.fn("webhooks.find")(function* (id: string) {
  const database = yield* Database
  const row = yield* database.query("webhooks.find", (db) =>
    db.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, id)).get(),
  )
  if (!row) return yield* new WebhookNotFound({ id })
  return row
})

/** Drops empty lists, so `{ mailboxIds: [] }` means no mailbox filter rather than "match nothing". */
const normalizeFilter = (filter: WebhookFilter | null | undefined): WebhookFilter | null => {
  if (!filter) return null
  const out: Record<string, ReadonlyArray<string>> = {}
  for (const key of ["mailboxIds", "streams", "campaignIds", "topicIds"] as const) {
    const list: ReadonlyArray<string> | undefined = filter[key]
    if (list && list.length > 0) out[key] = [...new Set(list)]
  }
  return Object.keys(out).length > 0 ? (out as WebhookFilter) : null
}

/** The event field each filter list checks. */
const FILTER_FIELDS = {
  mailboxIds: "mailboxId",
  streams: "stream",
  campaignIds: "campaignId",
  topicIds: "topicId",
} as const

/**
 * Whether an event passes an endpoint's filter: every list given must contain the event's value for
 * its field. An event without that field (a contact event under a mailbox filter) doesn't pass.
 */
export const matchesFilter = (filter: WebhookFilter | null | undefined, data: Record<string, unknown>) => {
  if (!filter) return true
  for (const key of Object.keys(FILTER_FIELDS) as Array<keyof typeof FILTER_FIELDS>) {
    const list: ReadonlyArray<string> | undefined = filter[key]
    if (!list || list.length === 0) continue
    const value = data[FILTER_FIELDS[key]]
    if (typeof value !== "string" || !list.includes(value)) return false
  }
  return true
}

/** Sends an unpaused endpoint's held deliveries, oldest first. */
const drainHeld = Effect.fn("webhooks.drainHeld")(function* (endpointId: string) {
  const database = yield* Database
  const held = yield* database.query("webhooks.held", (db) =>
    db
      .select({ id: webhookDeliveries.id })
      .from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.endpointId, endpointId), eq(webhookDeliveries.status, "paused")))
      .orderBy(asc(webhookDeliveries.createdAt), asc(webhookDeliveries.id))
      .all(),
  )
  if (held.length === 0) return 0
  yield* database.query("webhooks.unhold", (db) =>
    db
      .update(webhookDeliveries)
      .set({ status: "pending", nextAttemptAt: Date.now() })
      .where(and(eq(webhookDeliveries.endpointId, endpointId), eq(webhookDeliveries.status, "paused")))
      .run(),
  )
  yield* (yield* WebhookQueue).enqueueMany(held.map((h) => h.id))
  return held.length
})

export const createEndpoint = Effect.fn("webhooks.create")(function* (input: {
  readonly url: string
  readonly description?: string | undefined
  readonly events?: ReadonlyArray<string> | undefined
  readonly filter?: WebhookFilter | null | undefined
  readonly paused?: boolean | undefined
  readonly preset?: { readonly kind: "agent-wake"; readonly mailboxId: string } | undefined
}) {
  // The agent-wake preset (HAL-3461): mail.received for one mailbox, whatever else was asked.
  let wakeAddress: string | null = null
  if (input.preset) {
    const database = yield* Database
    const mailbox = yield* database.query("webhooks.presetMailbox", (db) =>
      db
        .select({ address: mailboxes.address })
        .from(mailboxes)
        .where(eq(mailboxes.id, input.preset?.mailboxId ?? ""))
        .get(),
    )
    if (!mailbox)
      return yield* new WebhookInvalid({ message: `No mailbox ${input.preset.mailboxId} to wake on.` })
    wakeAddress = mailbox.address
  }
  const events = input.preset ? ["mail.received"] : (input.events ?? [])
  if (events.length === 0)
    return yield* new WebhookInvalid({ message: "Choose the events to send, or a preset." })
  const problem = checkUrl(input.url) ?? checkEvents(events)
  if (problem) return yield* new WebhookInvalid({ message: problem })
  const database = yield* Database
  const box = yield* SecretBox
  const id = yield* (yield* Ids).next
  const secret = newSecret()
  const secretCiphertext = yield* box.seal(secret)
  const row = yield* database.query("webhooks.insert", (db) =>
    db
      .insert(webhookEndpoints)
      .values({
        id,
        url: input.url,
        description:
          input.description ?? (wakeAddress ? `Wakes an agent when mail reaches ${wakeAddress}` : null),
        events: [...events],
        filter: input.preset ? { mailboxIds: [input.preset.mailboxId] } : normalizeFilter(input.filter),
        paused: input.paused ?? false,
        secretCiphertext,
        updatedAt: Date.now(),
      })
      .returning()
      .get(),
  )
  return { endpoint: describeEndpoint(row), secret }
})

export const listEndpoints = Effect.fn("webhooks.list")(function* () {
  const database = yield* Database
  const rows = yield* database.query("webhooks.list", (db) =>
    db.select().from(webhookEndpoints).orderBy(desc(webhookEndpoints.createdAt)).all(),
  )
  const counts = yield* deadLetterCounts()
  const held = yield* deadLetterCounts(undefined, "paused")
  return rows.map((row) => describeEndpoint(row, counts.get(row.id) ?? 0, held.get(row.id) ?? 0))
})

export const getEndpoint = Effect.fn("webhooks.get")(function* (id: string) {
  return yield* withDeadLetters(yield* findEndpoint(id))
})

export const updateEndpoint = Effect.fn("webhooks.update")(function* (
  id: string,
  patch: {
    readonly url?: string | undefined
    readonly description?: string | null | undefined
    readonly events?: ReadonlyArray<string> | undefined
    readonly enabled?: boolean | undefined
    readonly filter?: WebhookFilter | null | undefined
    readonly paused?: boolean | undefined
  },
) {
  const current = yield* findEndpoint(id)
  const problem =
    (patch.url ? checkUrl(patch.url) : undefined) ?? (patch.events ? checkEvents(patch.events) : undefined)
  if (problem) return yield* new WebhookInvalid({ message: problem })
  const database = yield* Database
  const row = yield* database.query("webhooks.update", (db) =>
    db
      .update(webhookEndpoints)
      .set({
        url: patch.url ?? current.url,
        description: patch.description === undefined ? current.description : patch.description,
        events: patch.events ? [...patch.events] : current.events,
        enabled: patch.enabled ?? current.enabled,
        filter: patch.filter === undefined ? current.filter : normalizeFilter(patch.filter),
        paused: patch.paused ?? current.paused,
        updatedAt: Date.now(),
      })
      .where(eq(webhookEndpoints.id, id))
      .returning()
      .get(),
  )
  // Unpausing sends what was held, oldest first.
  if (current.paused && patch.paused === false) yield* drainHeld(id)
  return yield* withDeadLetters(row)
})

export const deleteEndpoint = Effect.fn("webhooks.delete")(function* (id: string) {
  const current = yield* findEndpoint(id)
  const database = yield* Database
  yield* database.query("webhooks.delete", (db) =>
    db.delete(webhookEndpoints).where(eq(webhookEndpoints.id, id)).run(),
  )
  yield* clearAlert(`webhook_dead_letter:${id}`, "webhooks")
  return describeEndpoint(current, 0)
})

/** A new secret; the old one stops working at once. Returned this one time. */
export const rotateSecret = Effect.fn("webhooks.rotate")(function* (id: string) {
  yield* findEndpoint(id)
  const database = yield* Database
  const secret = newSecret()
  const secretCiphertext = yield* (yield* SecretBox).seal(secret)
  const row = yield* database.query("webhooks.rotate", (db) =>
    db
      .update(webhookEndpoints)
      .set({ secretCiphertext, updatedAt: Date.now() })
      .where(eq(webhookEndpoints.id, id))
      .returning()
      .get(),
  )
  return { endpoint: yield* withDeadLetters(row), secret }
})

export const listDeliveries = Effect.fn("webhooks.deliveries")(function* (
  endpointId: string,
  filter: {
    readonly status?: "pending" | "succeeded" | "retrying" | "dead" | "paused" | undefined
    readonly cursor?: string | undefined
    readonly limit: number
  },
) {
  yield* findEndpoint(endpointId)
  const database = yield* Database
  const [cursorAt, cursorId] = filter.cursor ? filter.cursor.split(":") : []
  const rows = yield* database.query("webhooks.deliveries", (db) =>
    db
      .select()
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.endpointId, endpointId),
          filter.status ? eq(webhookDeliveries.status, filter.status) : undefined,
          cursorAt && cursorId
            ? or(
                lt(webhookDeliveries.createdAt, Number(cursorAt)),
                and(eq(webhookDeliveries.createdAt, Number(cursorAt)), lt(webhookDeliveries.id, cursorId)),
              )
            : undefined,
        ),
      )
      .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
      .limit(filter.limit + 1)
      .all(),
  )
  const page = rows.slice(0, filter.limit)
  const last = page.at(-1)
  return {
    deliveries: page.map((d) => ({
      id: d.id,
      eventId: d.eventId,
      eventType: d.eventType,
      status: d.status,
      attempts: d.attempts,
      lastStatusCode: d.lastStatusCode,
      lastError: d.lastError,
      lastDurationMs: d.lastDurationMs,
      lastAttemptAt: d.lastAttemptAt,
      nextAttemptAt: d.nextAttemptAt,
      createdAt: d.createdAt,
      payload: JSON.parse(d.payload) as unknown,
      requestId: d.requestId,
    })),
    nextCursor: rows.length > filter.limit && last ? `${last.createdAt}:${last.id}` : null,
  }
})

/** Hands deliveries to the webhook queue; the consumer does the HTTP. */
export class WebhookQueue extends Context.Service<
  WebhookQueue,
  {
    enqueue(deliveryId: string, delaySeconds: number): Effect.Effect<void>
    /** Many at once, now: a queue batch holds at most 100 messages. */
    enqueueMany(deliveryIds: ReadonlyArray<string>): Effect.Effect<void>
  }
>()("mailyard/WebhookQueue") {
  static readonly layer = Layer.effect(
    WebhookQueue,
    Effect.gen(function* () {
      const { WEBHOOK_QUEUE } = yield* Bindings
      return WebhookQueue.of({
        enqueue: (deliveryId, delaySeconds) =>
          Effect.promise(() =>
            WEBHOOK_QUEUE.send({ deliveryId }, { delaySeconds: Math.min(Math.max(delaySeconds, 0), 43200) }),
          ),
        enqueueMany: (deliveryIds) =>
          Effect.promise(async () => {
            for (let i = 0; i < deliveryIds.length; i += 100)
              await WEBHOOK_QUEUE.sendBatch(
                deliveryIds.slice(i, i + 100).map((deliveryId) => ({ body: { deliveryId } })),
              )
          }),
      })
    }),
  )
}

export const WebhookJob = Schema.Struct({ deliveryId: Schema.String })

/**
 * Records a delivery for every enabled endpoint subscribed to `type` and queues them. The event id is
 * shared by all of an event's deliveries, so receivers can de-duplicate across retries.
 */
export const emit = Effect.fn("webhooks.emit")(function* (
  type: WebhookEvent,
  data: Record<string, unknown>,
  /** Deliver to this endpoint only (an inbox rule's webhook action), whatever events it subscribes to. */
  onlyEndpointId?: string,
  /** Names the event, so recording it again after a failure makes no second delivery. */
  key?: string,
) {
  const database = yield* Database
  const endpoints = yield* database.query("webhooks.subscribers", (db) =>
    db.select().from(webhookEndpoints).where(eq(webhookEndpoints.enabled, true)).all(),
  )
  const targets = onlyEndpointId
    ? endpoints.filter((e) => e.id === onlyEndpointId)
    : endpoints.filter(
        (e) => (e.events.includes("*") || e.events.includes(type)) && matchesFilter(e.filter, data),
      )
  if (targets.length === 0) return 0
  const ids = yield* Ids
  const eventId = `evt_${key ?? (yield* ids.next)}`
  const payload = JSON.stringify({ id: eventId, type, createdAt: new Date().toISOString(), data })
  const requestId = currentRequestId()
  const queue = yield* WebhookQueue
  for (const endpoint of targets) {
    const id = key ? `whd_${key}_${endpoint.id}` : `whd_${yield* ids.next}`
    // A paused endpoint keeps its deliveries, held, to send in order when it's unpaused.
    const status = endpoint.paused ? ("paused" as const) : ("pending" as const)
    yield* database.query("webhooks.deliveryInsert", (db) =>
      db
        .insert(webhookDeliveries)
        .values({ id, endpointId: endpoint.id, eventId, eventType: type, payload, status, requestId })
        .onConflictDoNothing({ target: webhookDeliveries.id })
        .run(),
    )
    if (!endpoint.paused) yield* queue.enqueue(id, 0)
  }
  return targets.length
})

/** Never let a webhook fan-out fail the thing that triggered it. */
export const emitSafely = (type: WebhookEvent, data: Record<string, unknown>, onlyEndpointId?: string) =>
  emit(type, data, onlyEndpointId).pipe(
    Effect.catchCause((cause) => Effect.logError(`webhooks: could not record ${type}`, cause)),
    Effect.asVoid,
  )

/** One HTTP attempt for one delivery, as the queue consumer runs it. */
export const deliver = Effect.fn("webhooks.deliver")(function* (deliveryId: string) {
  const database = yield* Database
  const delivery = yield* database.query("webhooks.deliveryFind", (db) =>
    db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, deliveryId)).get(),
  )
  if (!delivery || delivery.status === "succeeded" || delivery.status === "dead") return "skipped" as const
  const endpoint = yield* database.query("webhooks.endpointFind", (db) =>
    db.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, delivery.endpointId)).get(),
  )
  if (!endpoint?.enabled) return "skipped" as const
  if (endpoint.paused) {
    // Paused after this was queued: hold it with the rest, to go in order on unpause.
    yield* database.query("webhooks.hold", (db) =>
      db
        .update(webhookDeliveries)
        .set({ status: "paused" })
        .where(eq(webhookDeliveries.id, deliveryId))
        .run(),
    )
    return "held" as const
  }

  const secret = yield* (yield* SecretBox).open(endpoint.secretCiphertext)
  const timestamp = Math.floor(Date.now() / 1000)
  const signature = yield* Effect.promise(() => sign(secret, delivery.eventId, timestamp, delivery.payload))
  const started = Date.now()
  const result = yield* Effect.promise(async () => {
    try {
      const response = await fetch(endpoint.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Mailyard-Webhooks/1",
          "webhook-id": delivery.eventId,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": signature,
          ...(delivery.requestId ? { "x-mailyard-request-id": delivery.requestId } : {}),
        },
        body: delivery.payload,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      return {
        ok: response.ok,
        status: response.status,
        error: response.ok ? null : (await response.text()).slice(0, 500),
      }
    } catch (e) {
      return { ok: false, status: null, error: e instanceof Error ? e.message : String(e) }
    }
  })
  const attempts = delivery.attempts + 1
  const now = Date.now()
  const duration = now - started

  if (result.ok) {
    yield* database.query("webhooks.succeeded", (db) =>
      db.batch([
        db
          .update(webhookDeliveries)
          .set({
            status: "succeeded",
            attempts,
            lastStatusCode: result.status,
            lastError: null,
            lastDurationMs: duration,
            lastAttemptAt: now,
            nextAttemptAt: null,
          })
          .where(eq(webhookDeliveries.id, deliveryId)),
        db.update(webhookEndpoints).set({ lastSuccessAt: now }).where(eq(webhookEndpoints.id, endpoint.id)),
      ]),
    )
    return "succeeded" as const
  }

  const dead = attempts >= MAX_WEBHOOK_ATTEMPTS
  const delay = webhookRetryDelay(attempts)
  yield* database.query("webhooks.failed", (db) =>
    db.batch([
      db
        .update(webhookDeliveries)
        .set({
          status: dead ? "dead" : "retrying",
          attempts,
          lastStatusCode: result.status,
          lastError: result.error,
          lastDurationMs: duration,
          lastAttemptAt: now,
          nextAttemptAt: dead ? null : now + delay * 1000,
        })
        .where(eq(webhookDeliveries.id, deliveryId)),
      db.update(webhookEndpoints).set({ lastFailureAt: now }).where(eq(webhookEndpoints.id, endpoint.id)),
    ]),
  )
  if (!dead) yield* (yield* WebhookQueue).enqueue(deliveryId, delay)
  else yield* syncDeadLetterAlert(endpoint)
  return dead ? ("dead" as const) : ("retrying" as const)
})

/**
 * `webhook_dead_letter:<endpoint>`: open while the endpoint has deliveries that failed for good, with
 * their count; cleared when replays (or deleting the endpoint) leave none.
 */
export const syncDeadLetterAlert = (endpoint: { readonly id: string; readonly url: string }) =>
  Effect.gen(function* () {
    const database = yield* Database
    const row = yield* database.query("webhooks.deadCount", (db) =>
      db
        .select({ n: sql<number>`count(*)` })
        .from(webhookDeliveries)
        .where(and(eq(webhookDeliveries.endpointId, endpoint.id), eq(webhookDeliveries.status, "dead")))
        .get(),
    )
    const n = row?.n ?? 0
    const key = `webhook_dead_letter:${endpoint.id}`
    if (n === 0) return yield* clearAlert(key, "webhooks")
    yield* raiseAlert({
      key,
      kind: "webhook_dead_letter",
      severity: "warning",
      title: `${n} webhook ${n === 1 ? "delivery" : "deliveries"} to ${hostOf(endpoint.url)} failed for good`,
      detail: `Mailyard stopped after ${MAX_WEBHOOK_ATTEMPTS} tries, or after three days without getting one out. Each delivery says why. Fix the endpoint, then replay them.`,
      subject: { type: "webhook", id: endpoint.id },
      count: n,
    })
  }).pipe(
    Effect.catchCause((cause) => Effect.logError("webhooks: could not update the dead-letter alert", cause)),
  )

const hostOf = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** Sends a dead (or any) delivery again, from attempt one. */
export const replay = Effect.fn("webhooks.replay")(function* (endpointId: string, deliveryId: string) {
  const database = yield* Database
  const row = yield* database.query("webhooks.replay", (db) =>
    db
      .update(webhookDeliveries)
      .set({ status: "pending", attempts: 0, nextAttemptAt: Date.now() })
      .where(and(eq(webhookDeliveries.id, deliveryId), eq(webhookDeliveries.endpointId, endpointId)))
      .returning()
      .get(),
  )
  if (!row) return yield* new WebhookNotFound({ id: deliveryId })
  yield* (yield* WebhookQueue).enqueue(deliveryId, 0)
  // One fewer dead letter; if this one dies again, the alert comes back with it.
  const endpoint = yield* database.query("webhooks.replayEndpoint", (db) =>
    db
      .select({ id: webhookEndpoints.id, url: webhookEndpoints.url })
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.id, endpointId))
      .get(),
  )
  if (endpoint) yield* syncDeadLetterAlert(endpoint)
  return { id: row.id, status: row.status }
})

/** A delivery this far past its time lost its queue job: the longest wait between tries is 32 minutes. */
const STRANDED_MS = 3_600_000
const STRANDED_PER_SWEEP = 500
/** One nobody could send for this long is closed, so old news doesn't arrive as if it were new. */
const STRANDED_GIVE_UP_MS = 3 * 24 * 3_600_000

/**
 * The hourly sweep for deliveries nothing is working on: their job ran out of retries while the database
 * was down, or was never queued. They go back on the queue, or, when they're days old, become dead
 * letters, which raise the alert and can be replayed. Receivers de-duplicate on webhook-id as ever.
 */
export const sweepStrandedDeliveries = Effect.fn("webhooks.sweepStranded")(function* (now = Date.now()) {
  const database = yield* Database
  const due = sql<number>`coalesce(${webhookDeliveries.nextAttemptAt}, ${webhookDeliveries.createdAt})`
  const found = yield* database.query("webhooks.stranded", (db) =>
    db
      .select({
        id: webhookDeliveries.id,
        createdAt: webhookDeliveries.createdAt,
        endpointId: webhookEndpoints.id,
        url: webhookEndpoints.url,
      })
      .from(webhookDeliveries)
      .innerJoin(webhookEndpoints, eq(webhookEndpoints.id, webhookDeliveries.endpointId))
      .where(
        and(
          // d1: bounded: two statuses.
          inArray(webhookDeliveries.status, ["pending", "retrying"]),
          sql`${due} < ${now - STRANDED_MS}`,
          eq(webhookEndpoints.enabled, true),
          eq(webhookEndpoints.paused, false),
        ),
      )
      .orderBy(webhookDeliveries.createdAt)
      .limit(STRANDED_PER_SWEEP)
      .all(),
  )
  /** Only those still stranded: an attempt under way, or another sweep, may have got there first. */
  const claim = (ids: ReadonlyArray<string>, set: Partial<typeof webhookDeliveries.$inferInsert>) =>
    Effect.forEach(chunksOf(ids), (chunk) =>
      database.query("webhooks.strandedClaim", (db) =>
        db
          .update(webhookDeliveries)
          .set(set)
          .where(
            and(
              inArray(webhookDeliveries.id, chunk),
              inArray(webhookDeliveries.status, ["pending", "retrying"]),
              sql`${due} < ${now - STRANDED_MS}`,
            ),
          )
          .returning({ id: webhookDeliveries.id })
          .all(),
      ),
    ).pipe(Effect.map((rows) => rows.flat().map((r) => r.id)))

  const old = found.filter((d) => d.createdAt < now - STRANDED_GIVE_UP_MS)
  const fresh = found.filter((d) => d.createdAt >= now - STRANDED_GIVE_UP_MS)
  const closed = yield* claim(
    old.map((d) => d.id),
    { status: "dead", nextAttemptAt: null, lastError: "Mailyard couldn't send it for three days." },
  )
  for (const [id, url] of new Map(old.map((d) => [d.endpointId, d.url])))
    yield* syncDeadLetterAlert({ id, url })
  const requeued = yield* claim(
    fresh.map((d) => d.id),
    { nextAttemptAt: now },
  )
  if (requeued.length > 0) yield* (yield* WebhookQueue).enqueueMany(requeued)
  return { requeued: requeued.length, closed: closed.length }
})

/** How many dead deliveries one bulk replay takes; the rest wait for the next call (`remaining`). */
export const REPLAY_PAGE = 500

/**
 * `POST /v1/webhooks/{id}/deliveries/replay { status: "dead" }`: every dead delivery of an endpoint,
 * from attempt one, a page at a time, oldest first, through the normal queue. Their order is kept
 * only as far as the queue keeps it; receivers de-duplicate on webhook-id as for any retry.
 */
export const replayDead = Effect.fn("webhooks.replayDead")(function* (endpointId: string) {
  const endpoint = yield* findEndpoint(endpointId)
  const database = yield* Database
  const page = yield* database.query("webhooks.deadPage", (db) =>
    db
      .select({ id: webhookDeliveries.id })
      .from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.endpointId, endpointId), eq(webhookDeliveries.status, "dead")))
      .orderBy(webhookDeliveries.createdAt)
      .limit(REPLAY_PAGE)
      .all(),
  )
  const ids = page.map((r) => r.id)
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90)
    yield* database.query("webhooks.replayDead", (db) =>
      db
        .update(webhookDeliveries)
        .set({ status: "pending", attempts: 0, nextAttemptAt: Date.now() })
        .where(and(inArray(webhookDeliveries.id, chunk), eq(webhookDeliveries.status, "dead")))
        .run(),
    )
    yield* (yield* WebhookQueue).enqueueMany(chunk)
  }
  const left = (yield* deadLetterCounts([endpointId])).get(endpointId) ?? 0
  yield* syncDeadLetterAlert(endpoint)
  return { replayed: ids.length, remaining: left }
})

/** Queues a `ping`-style test event to one endpoint, regardless of its subscriptions. */
export const sendTest = Effect.fn("webhooks.test")(function* (endpointId: string, event?: WebhookEvent) {
  const endpoint = yield* findEndpoint(endpointId)
  const database = yield* Database
  const ids = yield* Ids
  const eventId = `evt_${yield* ids.next}`
  const id = `whd_${yield* ids.next}`
  // A sample of the event the receiver will really get, or a plain ping (HAL-3464).
  const eventType = event ?? "webhook.test"
  const payload = JSON.stringify({
    id: eventId,
    type: eventType,
    createdAt: new Date().toISOString(),
    data: event ? sampleEventData(event) : { message: "A test event from Mailyard." },
  })
  yield* database.query("webhooks.testInsert", (db) =>
    db
      .insert(webhookDeliveries)
      .values({
        id,
        endpointId: endpoint.id,
        eventId,
        eventType,
        payload,
        status: "pending",
        requestId: currentRequestId(),
      })
      .run(),
  )
  // A test goes even to a paused endpoint: it's how you check one before unpausing it.
  yield* (yield* WebhookQueue).enqueue(id, 0)
  return { deliveryId: id, eventId, eventType }
})
