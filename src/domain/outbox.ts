import { and, asc, eq, inArray, isNotNull, isNull, lt, notInArray, or, sql } from "drizzle-orm"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { Bindings } from "../Bindings.ts"
import { getCompliance, trackingOrigin } from "../campaigns/compliance.ts"
import { contacts, messageRecipients, messagesOut, suppressions } from "../db/schema.ts"
import {
  type Attachment,
  BlobStore,
  Ids,
  type Outgoing,
  type SendError,
  Sender,
  validate,
} from "../kit/index.ts"
import { SEND_UNCONFIRMED } from "../mailbox/types.ts"
import { Database, queryIn } from "../services/Database.ts"
import { Governor } from "../services/Governor.ts"
import { Mailboxes } from "../services/Mailboxes.ts"
import { SendQueue } from "../services/SendQueue.ts"
import { renderTemplate, type TemplateSource } from "../templates/render.ts"
import { instrument } from "../tracking/track.ts"
import { getBrand } from "./brand.ts"
import { isBlocked, previewContact, upsertContact } from "./contacts.ts"
import { bumpDailyStat } from "./deliveryEvents.ts"
import { publishMailEvent } from "./mailEvents.ts"
import { resolveForSend, TemplateMissing } from "./templates.ts"
import { emitSafely } from "./webhooks.ts"
import { DELETING_ERROR, pendingDeletion } from "./workspaceDeletion.ts"

export interface Party {
  readonly email: string
  readonly name?: string | undefined
}

export interface TransactionalRequest {
  readonly recipients: ReadonlyArray<Party>
  readonly subject?: string | undefined
  readonly body?: string | undefined
  readonly from?: Party | undefined
  readonly reply?: string | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly data?: Readonly<Record<string, unknown>> | undefined
  readonly template?: string | undefined
  /** The template's version, pinned when the send was held: what's approved is what goes. */
  readonly templateVersion?: number | undefined
  readonly subscribed?: boolean | undefined
  readonly attachments?: ReadonlyArray<{ filename: string; content: string; contentType: string }> | undefined
  /** Opens and clicks to track, and the API origin (a configured tracking origin wins over it). */
  readonly track?: { readonly opens: boolean; readonly clicks: boolean; readonly origin: string } | undefined
  readonly apiKeyId: string
  readonly idempotencyKey?: string | undefined
}

export class SendRequestInvalid extends Schema.TaggedError<SendRequestInvalid>()("SendRequestInvalid", {
  field: Schema.String,
  message: Schema.String,
}) {}

/**
 * A request as it can wait for approval: its template is fixed to the version published now, by id, so
 * publishing another (or renaming one) meanwhile doesn't change what a person said yes to.
 */
export const pinTemplate = Effect.fn("outbox.pinTemplate")(function* (request: TransactionalRequest) {
  if (!request.template) return request
  const { template, version, source } = yield* resolveForSend(request.template)
  return {
    ...request,
    template: template.id,
    templateName: template.name,
    templateVersion: version.version,
    subject: request.subject ?? source.subject,
  }
})

/** Giving up on a deferred message after this many attempts marks it failed, about two hours in. */
export const MAX_ATTEMPTS = 8

/**
 * How long a message waits for the account's daily quota, tried hourly and not counted as attempts. The
 * quota comes back at midnight UTC, and a backlog can use up more than one day's.
 */
export const QUOTA_PATIENCE_MS = 3 * 24 * 3_600_000
/** Mailyard's own mail is a sign-in link or a notice, stale by then, and its stored copy is purged at 24 h. */
const SYSTEM_QUOTA_PATIENCE_MS = 20 * 3_600_000

/** "Name <email>" or a bare address. */
export const parseParty = (raw: string): Party => {
  const match = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(raw)
  if (!match) return { email: raw.trim() }
  const name = (match[1] ?? "").trim()
  return name ? { name, email: (match[2] ?? "").trim() } : { email: (match[2] ?? "").trim() }
}

const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const toBase64 = (bytes: Uint8Array) => {
  let binary = ""
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary)
}

/** The rendered message as stored in R2: attachments base64-encoded so it round-trips through JSON. */
export const encodeRendered = (m: Outgoing) =>
  JSON.stringify({ ...m, attachments: m.attachments?.map((a) => ({ ...a, content: toBase64(a.content) })) })

type StoredAttachment = Omit<Attachment, "content"> & { readonly content: string }

export const decodeRendered = (json: string): Outgoing => {
  const { attachments, ...rest } = JSON.parse(json) as Omit<Outgoing, "attachments"> & {
    readonly attachments?: ReadonlyArray<StoredAttachment>
  }
  return attachments
    ? { ...rest, attachments: attachments.map((a) => ({ ...a, content: fromBase64(a.content) })) }
    : rest
}

export const renderedKey = (id: string) => `out/${id}.json`

/**
 * Whether anyone may read a message's stored copy. Mailyard's own mail (`system`) is written to one
 * person, so no route returns its body, whoever asks.
 */
export const bodyIsReadable = (stream: (typeof messagesOut.$inferSelect)["stream"]) => stream !== "system"

/**
 * Deletes the stored copy of one of Mailyard's own messages. The copy exists only so a deferred send can
 * be retried. The row forgets its key last, so a delete that fails is found again by `purgeSystemCopies`.
 */
const dropSystemCopy = Effect.fn("outbox.dropSystemCopy")(function* (id: string) {
  const database = yield* Database
  yield* (yield* BlobStore).delete(renderedKey(id))
  yield* database.query("messagesOut.dropCopy", (db) =>
    db
      .update(messagesOut)
      .set({ renderedKey: null })
      .where(and(eq(messagesOut.id, id), eq(messagesOut.stream, "system")))
      .run(),
  )
})

/** After an attempt: the copy goes unless Mailyard will retry from it. The mail itself is already dealt with, so a failure here is logged and left to the sweep. */
const settleSystemCopy = (id: string, stream: string, status: string) =>
  stream === "system" && status !== "deferred"
    ? dropSystemCopy(id).pipe(
        Effect.catchCause((cause) => Effect.logError(`outbox: could not drop the copy of ${id}`, cause)),
      )
    : Effect.void

/** Retries of a deferred send end well inside this; a system copy older than it is never needed again. */
const SYSTEM_COPY_MS = 24 * 3_600_000
const SYSTEM_COPIES_PER_SWEEP = 200

/**
 * The hourly sweep for copies of Mailyard's own mail that outlived their use: ones stored before copies
 * were dropped, and any whose delete failed. Returns how many it removed.
 */
export const purgeSystemCopies = Effect.fn("outbox.purgeSystemCopies")(function* (now = Date.now()) {
  const database = yield* Database
  const rows = yield* database.query("messagesOut.systemCopies", (db) =>
    db
      .select({ id: messagesOut.id })
      .from(messagesOut)
      .where(
        and(
          eq(messagesOut.stream, "system"),
          isNotNull(messagesOut.renderedKey),
          or(
            notInArray(messagesOut.status, ["queued", "deferred"]),
            lt(messagesOut.createdAt, now - SYSTEM_COPY_MS),
          ),
        ),
      )
      .orderBy(asc(messagesOut.createdAt))
      .limit(SYSTEM_COPIES_PER_SWEEP)
      .all(),
  )
  yield* Effect.forEach(rows, (row) => dropSystemCopy(row.id), { concurrency: 5, discard: true })
  return rows.length
})

const party = (p: Party) => (p.name ? { email: p.email, name: p.name } : { email: p.email })

/** What a request renders: its template at the version it names, its own subject and body, or both. */
const templateFor = Effect.fn("outbox.templateFor")(function* (request: TransactionalRequest) {
  let source: TemplateSource
  let templateId: string | undefined
  let templateVersion: number | undefined
  if (request.template) {
    const resolved = yield* resolveForSend(request.template, request.templateVersion ?? "published")
    if (resolved.template.archivedAt !== null)
      return yield* new TemplateMissing({ template: request.template, reason: "archived" })
    templateId = resolved.template.id
    templateVersion = resolved.version.version
    // Plunk lets a request override the template's subject or body.
    source = request.body
      ? { kind: "html", subject: request.subject ?? resolved.source.subject, source: request.body }
      : { ...resolved.source, subject: request.subject ?? resolved.source.subject }
  } else {
    if (!request.subject)
      return yield* new SendRequestInvalid({ field: "subject", message: "A subject is required." })
    if (!request.body) return yield* new SendRequestInvalid({ field: "body", message: "A body is required." })
    source = { kind: "html", subject: request.subject, source: request.body }
  }
  return { source, templateId, templateVersion }
})

const renderFor = (
  source: TemplateSource,
  contact: { readonly email: string; readonly name: string | null },
  recipient: Party,
  merged: Readonly<Record<string, unknown>>,
  brand: Parameters<typeof renderTemplate>[2],
) =>
  Effect.try({
    try: () =>
      renderTemplate(
        source,
        { ...merged, email: contact.email, name: contact.name ?? recipient.name, data: merged },
        brand,
      ),
    catch: (e) =>
      new SendRequestInvalid({ field: "template", message: e instanceof Error ? e.message : String(e) }),
  })

/** The data a recipient's message is rendered with, before what's stored on the contact. */
const dataFor = (request: TransactionalRequest, recipient: Party) =>
  recipient.name ? { ...request.data, name: recipient.name } : request.data

/**
 * Each recipient's email exactly as `sendTransactional` would render it now, without sending, storing or
 * touching a contact.
 */
export const previewTransactional = Effect.fn("outbox.preview")(function* (request: TransactionalRequest) {
  const { source } = yield* templateFor(request)
  const brand = yield* getBrand()
  return yield* Effect.forEach(request.recipients, (recipient) =>
    Effect.gen(function* () {
      const contact = yield* previewContact({
        email: recipient.email,
        name: recipient.name,
        data: dataFor(request, recipient),
      })
      const { subject, html, text } = yield* renderFor(source, contact, recipient, contact.merged, brand)
      return { to: contact.email, subject, html, text }
    }),
  )
})

/**
 * Sends a transactional email to each recipient, Plunk-style: the contact is created or updated, the
 * message rendered against their data, recorded in `messages_out` and stored in R2, then sent. A
 * temporary failure leaves it `deferred` on the send queue instead of failing the request.
 */
export const sendTransactional = Effect.fn("outbox.sendTransactional")(function* (
  request: TransactionalRequest,
) {
  const database = yield* Database
  const env = yield* Bindings

  const { source, templateId, templateVersion } = yield* templateFor(request)
  const brand = yield* getBrand()
  const from = request.from ?? (env.DEFAULT_FROM ? parseParty(env.DEFAULT_FROM) : undefined)
  if (!from) {
    return yield* new SendRequestInvalid({
      field: "from",
      message: "Sender email is required either in the request or as DEFAULT_FROM.",
    })
  }
  const attachments = request.attachments?.map((a) => ({
    filename: a.filename,
    type: a.contentType,
    content: fromBase64(a.content),
    disposition: "attachment" as const,
  }))

  // Render and validate every recipient's message before sending any, so one bad message fails the
  // request without half of it already sent.
  const prepared: Array<{ contact: { id: string; email: string }; message: Outgoing }> = []
  const suppressed = new Set(
    (yield* queryIn(
      "suppressions.forRecipients",
      request.recipients.map((r) => r.email.trim().toLowerCase()),
      (db, chunk) =>
        db
          .select({ email: suppressions.email })
          .from(suppressions)
          .where(
            and(
              inArray(suppressions.email, chunk),
              // A bulk-only suppression (a complaint narrowed to bulk mail) still lets transactional mail through.
              eq(suppressions.bulkOnly, false),
            ),
          )
          .all(),
    )).map((r) => r.email),
  )
  for (const recipient of request.recipients) {
    const { contact, merged } = yield* upsertContact({
      email: recipient.email,
      name: recipient.name,
      data: dataFor(request, recipient),
      subscribed: request.subscribed,
      whenNew: "unsubscribed",
    })
    const rendered = yield* renderFor(source, contact, recipient, merged, brand)
    const message: Outgoing = {
      from: party(from),
      to: [party(recipient)],
      ...(request.reply ? { replyTo: party(parseParty(request.reply)) } : {}),
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      ...(request.headers ? { headers: request.headers } : {}),
      ...(attachments ? { attachments } : {}),
    }
    prepared.push({ contact: { id: contact.id, email: contact.email }, message: yield* validate(message) })
  }

  const store = yield* BlobStore
  const ids = yield* Ids
  const deleting = (yield* pendingDeletion()) !== null
  const results: Array<{ contact: { id: string; email: string }; email: string; status: string }> = []
  const tracking = request.track && (request.track.opens || request.track.clicks) ? request.track : undefined
  const trackOrigin = tracking ? trackingOrigin(yield* getCompliance(), tracking.origin) : ""
  for (const [index, prep] of prepared.entries()) {
    const { contact } = prep
    const id = yield* ids.next
    const message = tracking
      ? yield* instrument(prep.message, {
          messageId: id,
          origin: trackOrigin,
          opens: tracking.opens,
          clicks: tracking.clicks,
        })
      : prep.message
    yield* store.put(renderedKey(id), new TextEncoder().encode(encodeRendered(message)), "application/json")
    yield* database.query("messagesOut.insert", (db) =>
      db
        .insert(messagesOut)
        .values({
          id,
          stream: "transactional",
          apiKeyId: request.apiKeyId,
          contactId: contact.id,
          templateId: templateId ?? null,
          templateVersion: templateVersion ?? null,
          tracked: Boolean(tracking),
          // One idempotency key covers the whole request; suffix it per recipient to keep rows unique.
          idempotencyKey: request.idempotencyKey
            ? `${request.apiKeyId}:${request.idempotencyKey}:${index}`
            : null,
          recipient: contact.email,
          sender: message.from.email,
          subject: message.subject,
          renderedKey: renderedKey(id),
        })
        .run(),
    )
    if (deleting) {
      // The workspace is being deleted (HAL-3448): nothing more goes out.
      yield* database.query("messagesOut.deleting", (db) =>
        db
          .update(messagesOut)
          .set({ status: "rejected", error: DELETING_ERROR, updatedAt: Date.now() })
          .where(eq(messagesOut.id, id))
          .run(),
      )
      results.push({ contact, email: id, status: "rejected" })
      continue
    }
    if (suppressed.has(contact.email)) {
      // Don't spend a send (or reputation) on an address that bounced or complained.
      yield* database.query("messagesOut.suppressed", (db) =>
        db
          .update(messagesOut)
          .set({
            status: "rejected",
            error: "SendSuppressed: recipient is on the suppression list",
            updatedAt: Date.now(),
          })
          .where(eq(messagesOut.id, id))
          .run(),
      )
      yield* emitSafely("message.rejected", {
        messageId: id,
        recipient: contact.email,
        reason: "SendSuppressed: recipient is on the suppression list",
        attempts: 0,
        stream: "transactional",
        campaignId: null,
        mailboxId: null,
      })
      results.push({ contact, email: id, status: "rejected" })
      continue
    }
    const status = yield* attempt(id, message, 0)
    yield* counted("transactional")(status)
    results.push({ contact, email: id, status })
  }
  return results
})

/**
 * Tells the governor about a send it didn't grant, once Email Service has taken it, so bulk mail
 * knows how much of the day's quota is left. Bulk streams were counted when granted.
 */
const counted = (stream: string) => (status: string) =>
  status === "sent" && (stream === "transactional" || stream === "mailbox" || stream === "reply")
    ? Governor.use((g) => g.consume(stream === "transactional" ? "transactional" : "mailbox", 1))
    : Effect.void

/**
 * Sends one already-rendered bulk message (a campaign, a test, an automation step): checked, recorded
 * in `messages_out` and stored in R2, then tried. The idempotency key makes a retried step a no-op,
 * returning the first attempt's row.
 */
export const sendBulkMessage = Effect.fn("outbox.sendBulk")(function* (input: {
  /** `system`: Mailyard's own mail to the people in the workspace (sign-in links, invites). */
  readonly stream: "campaign" | "automation" | "test" | "system"
  readonly message: Outgoing
  readonly contactId: string | null
  readonly campaignId: string | null
  readonly automationRunId?: string | null
  readonly templateId?: string | null
  readonly templateVersion?: number | null
  readonly variant?: "a" | "b" | null
  /** Opens and clicks to track, and the origin the tracking links point at. */
  readonly track?: { readonly opens: boolean; readonly clicks: boolean; readonly origin: string } | undefined
  readonly idempotencyKey: string
}) {
  const database = yield* Database
  const existing = yield* database.query("messagesOut.byKey", (db) =>
    db
      .select({ id: messagesOut.id, status: messagesOut.status })
      .from(messagesOut)
      .where(eq(messagesOut.idempotencyKey, input.idempotencyKey))
      .get(),
  )
  if (existing) return { id: existing.id, status: existing.status, duplicate: true }
  const id = yield* (yield* Ids).next
  const tracked = Boolean(input.track && (input.track.opens || input.track.clicks))
  const message = yield* validate(
    input.track && tracked
      ? yield* instrument(input.message, {
          messageId: id,
          origin: input.track.origin,
          opens: input.track.opens,
          clicks: input.track.clicks,
        })
      : input.message,
  )
  const recipient = (message.to[0]?.email ?? "").toLowerCase()
  yield* (yield* BlobStore).put(
    renderedKey(id),
    new TextEncoder().encode(encodeRendered(message)),
    "application/json",
  )
  const inserted = yield* database.query("messagesOut.insertBulk", (db) =>
    db
      .insert(messagesOut)
      .values({
        id,
        stream: input.stream,
        contactId: input.contactId,
        campaignId: input.campaignId,
        automationRunId: input.automationRunId ?? null,
        templateId: input.templateId ?? null,
        templateVersion: input.templateVersion ?? null,
        variant: input.variant ?? null,
        tracked,
        idempotencyKey: input.idempotencyKey,
        recipient,
        sender: message.from.email,
        subject: message.subject,
        renderedKey: renderedKey(id),
      })
      .onConflictDoNothing()
      .returning({ id: messagesOut.id })
      .get(),
  )
  // Lost a race with another attempt using the same key: that one sends.
  if (!inserted) {
    const winner = yield* database.query("messagesOut.byKey2", (db) =>
      db
        .select({ id: messagesOut.id, status: messagesOut.status })
        .from(messagesOut)
        .where(eq(messagesOut.idempotencyKey, input.idempotencyKey))
        .get(),
    )
    yield* settleSystemCopy(id, input.stream, "duplicate")
    return { id: winner?.id ?? id, status: winner?.status ?? "queued", duplicate: true }
  }
  const suppressed = yield* database.query("suppressions.one", (db) =>
    db
      .select({ email: suppressions.email })
      .from(suppressions)
      .where(
        input.stream === "test" || input.stream === "system"
          ? and(eq(suppressions.email, recipient), eq(suppressions.bulkOnly, false))
          : eq(suppressions.email, recipient),
      )
      .get(),
  )
  // The workspace is being deleted (HAL-3448): only Mailyard's own mail still goes out.
  const deleting = input.stream !== "system" && (yield* pendingDeletion()) !== null
  if (suppressed || deleting) {
    yield* database.query("messagesOut.suppressedBulk", (db) =>
      db
        .update(messagesOut)
        .set({
          status: "rejected",
          error: deleting ? DELETING_ERROR : "SendSuppressed: recipient is on the suppression list",
          updatedAt: Date.now(),
        })
        .where(eq(messagesOut.id, id))
        .run(),
    )
    yield* settleSystemCopy(id, input.stream, "rejected")
    return { id, status: "rejected" as const, duplicate: false }
  }
  const status = yield* attempt(id, message, 0)
  yield* settleSystemCopy(id, input.stream, status)
  return { id, status, duplicate: false }
})

/** One delivery attempt; records the outcome on the row and returns the new status. */
/** Which stream, campaign and mailbox a message came from, for its events' webhook filters (HAL-3464). */
const sourceOf = (id: string) =>
  Effect.gen(function* () {
    const database = yield* Database
    const row = yield* database
      .query("messagesOut.source", (db) =>
        db
          .select({
            stream: messagesOut.stream,
            campaignId: messagesOut.campaignId,
            mailboxId: messagesOut.mailboxId,
          })
          .from(messagesOut)
          .where(eq(messagesOut.id, id))
          .get(),
      )
      .pipe(Effect.orElseSucceed(() => undefined))
    return {
      stream: row?.stream ?? null,
      campaignId: row?.campaignId ?? null,
      mailboxId: row?.mailboxId ?? null,
    }
  })

export const attempt = Effect.fn("outbox.attempt")(function* (
  id: string,
  message: Outgoing,
  previousAttempts: number,
  /** How much longer it may wait for the quota; a first attempt always has some left. */
  quotaPatienceMs = QUOTA_PATIENCE_MS,
) {
  const database = yield* Database
  const sender = yield* Sender
  const queue = yield* SendQueue
  const attempts = previousAttempts + 1
  const now = Date.now()
  const outcome = yield* sender.send(message).pipe(
    // Two quick retries inside the request; anything slower goes to the queue.
    Effect.retry({
      schedule: Schedule.exponential("200 millis").pipe(Schedule.jittered),
      times: 2,
      while: (e: SendError) => e._tag === "SendDeferred",
    }),
    Effect.result,
  )

  if (outcome._tag === "Success") {
    yield* database
      .query("messagesOut.sent", (db) =>
        db
          .update(messagesOut)
          .set({
            status: "sent",
            cfMessageId: outcome.success.messageId,
            attempts,
            error: null,
            nextAttemptAt: null,
            updatedAt: now,
          })
          .where(eq(messagesOut.id, id))
          .run(),
      )
      .pipe(
        // The email is out: this row is what stops it going twice, so a passing database fault is ridden out.
        Effect.retry({ schedule: Schedule.exponential("200 millis").pipe(Schedule.jittered), times: 5 }),
      )
    const stream = yield* database.query("messagesOut.stream", (db) =>
      db
        .select({
          stream: messagesOut.stream,
          campaignId: messagesOut.campaignId,
          mailboxId: messagesOut.mailboxId,
          mailboxMessageId: messagesOut.mailboxMessageId,
        })
        .from(messagesOut)
        .where(eq(messagesOut.id, id))
        .get(),
    )
    // A mailbox's sent copy learns its Message-ID now (a deferred first attempt filed it without one),
    // so replies naming that id thread. Best effort: the send itself already succeeded.
    if (stream?.mailboxId && stream.mailboxMessageId && previousAttempts > 0) {
      yield* (yield* Mailboxes)
        .setMessageId(stream.mailboxId, stream.mailboxMessageId, outcome.success.messageId)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logError("outbox: could not update the sent copy's Message-ID", cause),
          ),
        )
    }
    yield* bumpDailyStat({
      day: new Date(now).toISOString().slice(0, 10),
      stream: stream?.stream ?? "transactional",
      provider: "",
      column: "sent",
    })
    yield* emitSafely("message.sent", {
      messageId: id,
      cfMessageId: outcome.success.messageId,
      recipient: message.to[0]?.email ?? null,
      subject: message.subject,
      stream: stream?.stream ?? "transactional",
      campaignId: stream?.campaignId ?? null,
      mailboxId: stream?.mailboxId ?? null,
    })
    if (stream?.mailboxId)
      yield* publishMailEvent({
        type: "message.sent",
        mailboxId: stream.mailboxId,
        outId: id,
        messageId: stream.mailboxMessageId ?? null,
        recipient: message.to[0]?.email ?? null,
        subject: message.subject,
        at: now,
      })
    return "sent"
  }

  const error = outcome.failure
  const describe = (e: SendError) =>
    e._tag === "SendSuppressed"
      ? "SendSuppressed: recipient is on the suppression list"
      : `${e._tag}: ${messageOf(e)}`
  const forQuota = error._tag === "QuotaExceeded"
  if (forQuota ? quotaPatienceMs > 0 : error._tag === "SendDeferred" && attempts < MAX_ATTEMPTS) {
    // Quota resets daily; anything else backs off exponentially from a minute.
    const delay = forQuota ? 3600 : 60 * 2 ** (attempts - 1)
    // Waiting for the quota says nothing about the message, so it keeps its tries for real faults.
    const counts = forQuota ? Math.max(previousAttempts, 1) : attempts
    yield* database.query("messagesOut.deferred", (db) =>
      db
        .update(messagesOut)
        .set({
          status: "deferred",
          attempts: counts,
          error: describe(error),
          nextAttemptAt: now + delay * 1000,
          updatedAt: now,
        })
        .where(eq(messagesOut.id, id))
        .run(),
    )
    yield* queue.enqueue({ messageId: id }, delay)
    yield* emitSafely("message.deferred", {
      messageId: id,
      recipient: message.to[0]?.email ?? null,
      reason: describe(error),
      attempts: counts,
      retryInSeconds: delay,
      ...(yield* sourceOf(id)),
    })
    return "deferred"
  }

  const status = error._tag === "SendSuppressed" ? "rejected" : "failed"
  yield* database.query("messagesOut.failed", (db) =>
    db
      .update(messagesOut)
      .set({ status, attempts, error: describe(error), nextAttemptAt: null, updatedAt: now })
      .where(eq(messagesOut.id, id))
      .run(),
  )
  if (error._tag === "SendSuppressed") {
    for (const email of error.recipients) {
      const before = yield* database.query("contacts.statusBefore", (db) =>
        db.select({ status: contacts.status }).from(contacts).where(eq(contacts.email, email)).get(),
      )
      yield* database.query("suppressions.upsert", (db) =>
        db
          .insert(suppressions)
          .values({
            email,
            reason: "manual",
            source: "cloudflare",
            syncedToCloudflare: true,
            messageId: id,
            note: "Cloudflare refused to send to this address: it's on Cloudflare's suppression list.",
            contactStatusBefore: before && !isBlocked(before.status) ? before.status : null,
            at: now,
          })
          .onConflictDoNothing()
          .run(),
      )
      yield* database.query("contacts.suppress", (db) =>
        db
          .update(contacts)
          .set({ status: "suppressed" })
          .where(and(eq(contacts.email, email), notInArray(contacts.status, ["bounced", "complained"])))
          .run(),
      )
    }
  }
  yield* emitSafely(status === "rejected" ? "message.rejected" : "message.failed", {
    messageId: id,
    recipient: message.to[0]?.email ?? null,
    reason: describe(error),
    attempts,
    ...(yield* sourceOf(id)),
  })
  return status
})

const messageOf = (e: SendError) =>
  e._tag === "InvalidMessage" ? e.reason : e._tag === "SendSuppressed" ? e.recipients.join(", ") : e.message

/** Settles what hangs off a message once a retry has decided it: its recipients, and who's watching. */
const settleRetried = Effect.fn("outbox.settleRetried")(function* (
  row: Pick<
    typeof messagesOut.$inferSelect,
    "id" | "stream" | "mailboxId" | "mailboxMessageId" | "recipient" | "subject"
  >,
  status: "sent" | "deferred" | "failed" | "rejected",
) {
  yield* settleRecipients(row.id, status, ["queued", "deferred"])
  yield* settleSystemCopy(row.id, row.stream, status)
  // Its copy has been in Sent since the first try, so the mailbox has to hear that it never went.
  if ((status === "failed" || status === "rejected") && row.mailboxId && row.mailboxMessageId)
    yield* publishMailEvent({
      type: "delivery",
      mailboxId: row.mailboxId,
      kind: status,
      outId: row.id,
      recipient: row.recipient,
      subject: row.subject,
      bounce: null,
      smtpResponse: null,
      at: Date.now(),
    })
})

/** Ends a message that can't be tried again, unless something settled it first. */
const giveUp = Effect.fn("outbox.giveUp")(function* (
  row: typeof messagesOut.$inferSelect,
  error: string,
  now: number,
) {
  const closed = yield* (yield* Database).query("messagesOut.giveUp", (db) =>
    db
      .update(messagesOut)
      .set({ status: "failed", error, nextAttemptAt: null, updatedAt: now })
      .where(
        and(
          eq(messagesOut.id, row.id),
          eq(messagesOut.status, row.status),
          isNull(messagesOut.cfMessageId),
          row.nextAttemptAt === null
            ? isNull(messagesOut.nextAttemptAt)
            : eq(messagesOut.nextAttemptAt, row.nextAttemptAt),
        ),
      )
      .returning({ id: messagesOut.id })
      .get(),
  )
  if (!closed) return false
  yield* emitSafely("message.failed", {
    messageId: row.id,
    recipient: row.recipient,
    reason: error,
    attempts: row.attempts,
    ...(yield* sourceOf(row.id)),
  })
  yield* settleRetried(row, "failed")
  return true
})

/**
 * The send queue's consumer: try a deferred message again. Returns what happened. The run that clears
 * `nextAttemptAt` holds the message, so two jobs for it can't both send; one that dies holding it leaves
 * a row `sweepStrandedSends` closes, because nothing can say whether it went.
 */
export const retryDeferred = Effect.fn("outbox.retryDeferred")(function* (id: string) {
  const database = yield* Database
  const store = yield* BlobStore
  const row = yield* database.query("messagesOut.find", (db) =>
    db.select().from(messagesOut).where(eq(messagesOut.id, id)).get(),
  )
  // Already sent, failed, or gone: the job is stale, nothing to do.
  // A row with a Cloudflare message id was accepted; Cloudflare retries its own deferrals, and a
  // resend from here would deliver twice.
  if (row?.status !== "deferred" || row.nextAttemptAt === null || row.cfMessageId !== null) return "skipped"
  const now = Date.now()
  const blob = row.renderedKey ? yield* store.get(row.renderedKey) : Option.none()
  if (Option.isNone(blob)) {
    const closed = yield* giveUp(row, "InvalidMessage: its rendered copy is missing from storage", now)
    return closed ? "failed" : "skipped"
  }
  const message = decodeRendered(new TextDecoder().decode(blob.value.body))
  const due = row.nextAttemptAt
  const claimed = yield* database.query("messagesOut.claimRetry", (db) =>
    db
      .update(messagesOut)
      .set({ nextAttemptAt: null, updatedAt: now })
      .where(
        and(
          eq(messagesOut.id, id),
          eq(messagesOut.status, "deferred"),
          eq(messagesOut.nextAttemptAt, due),
          isNull(messagesOut.cfMessageId),
        ),
      )
      .returning({ id: messagesOut.id })
      .get(),
  )
  if (!claimed) return "skipped"
  const patience = row.stream === "system" ? SYSTEM_QUOTA_PATIENCE_MS : QUOTA_PATIENCE_MS
  const status = yield* attempt(id, message, row.attempts, row.createdAt + patience - now)
  yield* counted(row.stream)(status)
  yield* settleRetried(row, status)
  return status
})

/** A retry this late lost its job, and a send this quiet lost its run. */
const STRANDED_MS = 3_600_000
/** Each kind, an hour: a long outage's backlog drains over a few sweeps. */
const STRANDED_PER_SWEEP = 200

/**
 * The hourly sweep for sends nothing is working on any more: a deferred message whose queue job was lost
 * (its retries ran out during an outage) goes back on the queue, and one whose run died while Email
 * Service may have had it is closed as unconfirmed, because sending it again could deliver it twice.
 */
export const sweepStrandedSends = Effect.fn("outbox.sweepStranded")(function* (now = Date.now()) {
  const database = yield* Database
  const queue = yield* SendQueue
  const before = now - STRANDED_MS
  // Written out, so `messages_out_open` serves it: a partial index can't be matched to bound values.
  const open = sql`${messagesOut.cfMessageId} is null and ${messagesOut.status} in ('queued', 'deferred')`
  const late = yield* database.query("messagesOut.requeueLate", (db) =>
    db
      .update(messagesOut)
      .set({ nextAttemptAt: now })
      .where(
        and(
          eq(messagesOut.status, "deferred"),
          isNull(messagesOut.cfMessageId),
          // d1: bounded: a subquery, which binds only its own few values.
          inArray(
            messagesOut.id,
            db
              .select({ id: messagesOut.id })
              .from(messagesOut)
              .where(
                and(open, sql`${messagesOut.status} = 'deferred'`, lt(messagesOut.nextAttemptAt, before)),
              )
              .orderBy(asc(messagesOut.nextAttemptAt))
              .limit(STRANDED_PER_SWEEP),
          ),
        ),
      )
      .returning({ id: messagesOut.id })
      .all(),
  )
  yield* Effect.forEach(late, (row) => queue.enqueue({ messageId: row.id }, 0), { discard: true })
  const dead = yield* database.query("messagesOut.deadRuns", (db) =>
    db
      .select()
      .from(messagesOut)
      .where(
        and(
          open,
          isNull(messagesOut.nextAttemptAt),
          sql`coalesce(${messagesOut.updatedAt}, ${messagesOut.createdAt}) < ${before}`,
        ),
      )
      .limit(STRANDED_PER_SWEEP)
      .all(),
  )
  const closed = yield* Effect.forEach(dead, (row) => giveUp(row, SEND_UNCONFIRMED, now))
  return { requeued: late.length, unconfirmed: closed.filter(Boolean).length }
})

/** Counts for the message log's filters. */
export const countByStatus = Effect.fn("outbox.countByStatus")(function* () {
  const database = yield* Database
  return yield* database.query("messagesOut.counts", (db) =>
    db
      .select({ status: messagesOut.status, count: sql<number>`count(*)` })
      .from(messagesOut)
      .groupBy(messagesOut.status)
      .all(),
  )
})

/** Past this, no attempt can still be running on a `queued` row: one attempt is three tries in a request. */
const ATTEMPT_MS = 5 * 60_000

/** Another run holds this send, or did a moment ago: look again later. */
export class SendInProgress extends Schema.TaggedError<SendInProgress>()("SendInProgress", {
  key: Schema.String,
}) {}

const envelopeCopy = Effect.fn("outbox.envelopeCopy")(function* (key: string | null) {
  if (!key) return null
  const blob = yield* (yield* BlobStore).get(key)
  return Option.isNone(blob) ? null : decodeRendered(new TextDecoder().decode(blob.value.body))
})

/**
 * Recipients still `queued` move with the message once it's accepted or refused as a whole. After a retry,
 * so do the ones the first try left `deferred`; otherwise that is Cloudflare's word on one of them, and stays.
 */
const settleRecipients = (
  id: string,
  status: "sent" | "deferred" | "failed" | "rejected",
  from: ReadonlyArray<"queued" | "deferred"> = ["queued"],
) =>
  Effect.gen(function* () {
    yield* (yield* Database).query("messageRecipients.sent", (db) =>
      db
        .update(messageRecipients)
        .set({ status, at: Date.now() })
        .where(
          // d1: bounded: two statuses at most.
          and(eq(messageRecipients.messageId, id), inArray(messageRecipients.status, from)),
        )
        .run(),
    )
  })

/**
 * What became of an earlier run of the same mailbox send, or null when there was none. A row past
 * `queued` was accepted or refused, so the caller finishes from there and never sends. A row still
 * `queued` means the run broke while Email Service had the message: `unconfirmed`, because nothing can
 * say whether it went. That row is closed as failed, once, and a person decides.
 */
export const priorMailboxSend = Effect.fn("outbox.priorMailboxSend")(function* (
  key: string,
  now = Date.now(),
) {
  const database = yield* Database
  const row = yield* database.query("messagesOut.mailboxByKey", (db) =>
    db.select().from(messagesOut).where(eq(messagesOut.idempotencyKey, key)).get(),
  )
  if (!row) return null
  if (row.status === "queued") {
    if (now - row.createdAt < ATTEMPT_MS) return yield* new SendInProgress({ key })
    const closed = yield* database.query("messagesOut.unconfirmed", (db) =>
      db
        .update(messagesOut)
        .set({ status: "failed", error: SEND_UNCONFIRMED, updatedAt: now })
        .where(and(eq(messagesOut.id, row.id), eq(messagesOut.status, "queued")))
        .returning({ id: messagesOut.id })
        .get(),
    )
    // It settled between the read and the write: look again.
    if (!closed) return yield* new SendInProgress({ key })
    yield* settleRecipients(row.id, "failed")
    return { outcome: "refused" as const, error: SEND_UNCONFIRMED }
  }
  if (row.status === "rejected" || row.status === "failed") {
    // Refused at the first attempt. A deferred send that failed later was already filed, and is resumed.
    const filed = row.attempts > 1
    if (!filed) return { outcome: "refused" as const, error: row.error ?? row.status }
  }
  yield* settleRecipients(
    row.id,
    row.status === "deferred" || row.status === "failed" || row.status === "rejected" ? row.status : "sent",
  )
  return {
    outcome: "accepted" as const,
    status: row.status,
    cfMessageId: row.cfMessageId,
    sentCopyId: row.mailboxMessageId,
    /** The message as it went out, for who it was addressed to (suppressed people left out). */
    sent: yield* envelopeCopy(row.renderedKey),
  }
})

/**
 * Sends one message from a mailbox: To, Cc and Bcc together, recorded in `messages_out` under the
 * `mailbox` stream with the sent copy's id, so delivery events and retries work as for any send.
 * Suppressed recipients are dropped from the message rather than failing it; if none are left it is
 * rejected. Returns the ledger id, the status, and the Message-ID Email Service assigned when sent.
 */
export const sendFromMailbox = Effect.fn("outbox.sendFromMailbox")(function* (input: {
  readonly mailboxId: string
  /** The sent copy filed in the mailbox, or null for mail the mailbox sends on its own (forwards, auto-replies). */
  readonly sentCopyId: string | null
  readonly apiKeyId: string | null
  readonly message: Outgoing
  /** Names this send, so a second run of the same job can't make a second email; see `priorMailboxSend`. */
  readonly idempotencyKey?: string | undefined
  /** Opens and clicks to track on this message, as its sender chose; the sent copy is never instrumented. */
  readonly track?:
    | { readonly opens: boolean; readonly clicks: boolean; readonly origin: string | null }
    | undefined
}) {
  const database = yield* Database
  const all = [...input.message.to, ...(input.message.cc ?? []), ...(input.message.bcc ?? [])]
  const suppressed = new Set(
    (yield* database.query("suppressions.forMailboxSend", (db) =>
      db
        .select({ email: suppressions.email })
        .from(suppressions)
        .where(
          and(
            // d1: bounded: a mailbox send has at most 50 recipients (MAX_RECIPIENTS).
            inArray(
              suppressions.email,
              all.map((a) => a.email.trim().toLowerCase()),
            ),
            eq(suppressions.bulkOnly, false),
          ),
        )
        .all(),
    )).map((r) => r.email),
  )
  const keep = (list: ReadonlyArray<Outgoing["to"][number]> | undefined) =>
    (list ?? []).filter((a) => !suppressed.has(a.email.trim().toLowerCase()))
  const to = keep(input.message.to)
  const cc = keep(input.message.cc)
  const bcc = keep(input.message.bcc)
  // Whoever is left keeps their field. If To emptied out, the first remaining Cc (or Bcc) moves up.
  const envelope =
    to.length > 0
      ? { to, cc, bcc }
      : cc.length > 0
        ? { to: cc.slice(0, 1), cc: cc.slice(1), bcc }
        : { to: bcc.slice(0, 1), cc: [], bcc: bcc.slice(1) }
  const id = yield* (yield* Ids).next
  const recipient = (input.message.to[0] ?? all[0])?.email ?? ""
  // Tracking needs an origin for its links: the configured tracking origin, else the API's own.
  const wants = input.track && (input.track.opens || input.track.clicks) ? input.track : undefined
  const trackOrigin = wants ? trackingOrigin(yield* getCompliance(), wants.origin ?? "") : ""
  const tracked = Boolean(wants && trackOrigin)
  const insert = (status: "queued" | "rejected", error: string | null) =>
    database
      .query("messagesOut.insertMailbox", (db) =>
        db
          .insert(messagesOut)
          .values({
            id,
            stream: "mailbox",
            apiKeyId: input.apiKeyId,
            recipient,
            sender: input.message.from.email,
            subject: input.message.subject,
            renderedKey: renderedKey(id),
            mailboxId: input.mailboxId,
            mailboxMessageId: input.sentCopyId,
            idempotencyKey: input.idempotencyKey ?? null,
            status,
            error,
            tracked: status === "queued" && tracked,
          })
          .onConflictDoNothing({ target: messagesOut.idempotencyKey })
          .returning({ id: messagesOut.id })
          .get(),
      )
      .pipe(
        // Another run took this key first, and it does the sending.
        Effect.filterOrFail(
          (row) => row !== undefined,
          () => new SendInProgress({ key: input.idempotencyKey ?? id }),
        ),
      )
  // Who it goes to, one row each, so each recipient's delivery can be shown (HAL-3408).
  const seedRecipients = (status: "queued" | "suppressed") =>
    Effect.gen(function* () {
      const { DB } = yield* Bindings
      const now = Date.now()
      const rows = [
        ...envelope.to.map((a) => ({ email: a.email, kind: "to" as const, status })),
        ...envelope.cc.map((a) => ({ email: a.email, kind: "cc" as const, status })),
        ...envelope.bcc.map((a) => ({ email: a.email, kind: "bcc" as const, status })),
        ...[...suppressed].map((email) => ({ email, kind: "to" as const, status: "suppressed" as const })),
      ]
      if (rows.length === 0) return
      yield* database.query("messageRecipients.seed", () =>
        DB.prepare(
          `insert into message_recipients (message_id, recipient, kind, status, at)
           select ?, lower(json_extract(value, '$.email')), json_extract(value, '$.kind'), json_extract(value, '$.status'), ?
           from json_each(?) where true on conflict(message_id, recipient) do nothing`,
        )
          .bind(id, now, JSON.stringify(rows))
          .run(),
      )
    })
  // The workspace is being deleted (HAL-3448): people's sends stop; the mailbox's own forwards and
  // auto-replies are part of receiving, which goes on.
  if (input.sentCopyId !== null && (yield* pendingDeletion()) !== null) {
    yield* insert("rejected", DELETING_ERROR)
    return {
      id,
      status: "rejected" as const,
      cfMessageId: null,
      error: DELETING_ERROR,
      suppressed: [...suppressed],
      message: input.message,
    }
  }
  const [first, ...restTo] = envelope.to
  if (!first) {
    const error = "SendSuppressed: every recipient is on the suppression list"
    yield* insert("rejected", error)
    yield* seedRecipients("suppressed")
    return {
      id,
      status: "rejected" as const,
      cfMessageId: null,
      error,
      suppressed: [...suppressed],
      message: input.message,
    }
  }
  const { cc: _cc, bcc: _bcc, ...base } = input.message
  const message: Outgoing = yield* validate({
    ...base,
    to: [first, ...restTo],
    ...(envelope.cc.length > 0 ? { cc: envelope.cc } : {}),
    ...(envelope.bcc.length > 0 ? { bcc: envelope.bcc } : {}),
  })
  // What goes out carries the pixel and the redirected links; `message`, filed as the sender's copy, doesn't,
  // so reading your own sent mail never counts as an open.
  const outgoing: Outgoing =
    tracked && wants
      ? yield* instrument(message, {
          messageId: id,
          origin: trackOrigin,
          opens: wants.opens,
          clicks: wants.clicks,
        })
      : message
  yield* (yield* BlobStore).put(
    renderedKey(id),
    new TextEncoder().encode(encodeRendered(outgoing)),
    "application/json",
  )
  // The row comes last before the send: from here a run that dies leaves the outcome unknown.
  yield* seedRecipients("queued")
  yield* insert("queued", null)
  const status = yield* attempt(id, outgoing, 0)
  yield* counted("mailbox")(status)
  // Accepted (or refused) as a whole: every recipient still queued moves with it.
  yield* settleRecipients(id, status)
  const row = yield* database.query("messagesOut.cfId", (db) =>
    db
      .select({ cfMessageId: messagesOut.cfMessageId, error: messagesOut.error })
      .from(messagesOut)
      .where(eq(messagesOut.id, id))
      .get(),
  )
  return {
    id,
    status,
    cfMessageId: row?.cfMessageId ?? null,
    error: row?.error ?? null,
    suppressed: [...suppressed],
    message,
  }
})
