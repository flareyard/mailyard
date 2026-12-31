import { and, desc, eq, inArray, lt, ne, or, sql } from "drizzle-orm"
import type { SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { fireMailReceived } from "../automations/mailTrigger.ts"
import { Bindings } from "../Bindings.ts"
import {
  inboundDeliveries,
  inboundFollowUps,
  inboundMessages,
  mailboxes,
  mailboxRules,
} from "../db/schema.ts"
import { looksLikeReport, parseReport, unpack } from "../dmarc/parse.ts"
import { domainForReportAddress, storeReport } from "../dmarc/reports.ts"
import type { Caller } from "../domain/apiKeys.ts"
import { CATEGORY_LABELS, categorize } from "../domain/assistant.ts"
import { syncInboundAlert } from "../domain/inboundAlert.ts"
import { publishMailEvent } from "../domain/mailEvents.ts"
import { PROBE_LOCAL, recordProbeArrival } from "../domain/testSend.ts"
import { oneClickUnsubscribe, tokenFromSubject, UNSUBSCRIBE_LOCAL } from "../domain/unsubscribe.ts"
import { emit } from "../domain/webhooks.ts"
import { BlobStore, Ids } from "../kit/index.ts"
import { readableInbound } from "../mail/access.ts"
import { callMailbox } from "../mail/rpc.ts"
import { BODY_TEXT_LIMIT, type InboundDelivery } from "../mailbox/types.ts"
import { notifyNewMail } from "../push/notifications.ts"
import { runEffects } from "../rules/effects.ts"
import { type FilingPlan, planFiling } from "../rules/filing.ts"
import { Assistant } from "../services/Assistant.ts"
import { chunksOf, Database } from "../services/Database.ts"
import { Mailboxes } from "../services/Mailboxes.ts"
import { type ParsedMessage, parseMessage, sha256Hex } from "./parse.ts"
import { type Resolution, resolveRecipient, Unroutable } from "./resolve.ts"

/** Email Routing refuses anything larger at the MX; the handler checks again rather than trust it. */
export const MAX_INBOUND_BYTES = 25 * 1024 * 1024

export const rawKeyOf = (sha256: string) => `raw/${sha256}.eml`
export const bodyKeyOf = (sha256: string) => `body/${sha256}.json`
export const attachmentKeyOf = (sha256: string) => `att/${sha256}`

/**
 * A stored message to file. It carries the envelope as well as the ledger id, so a job enqueued
 * when even the ledger write failed can still be filed: the raw bytes are already in R2.
 */
export const InboundJob = Schema.Struct({
  sha256: Schema.String,
  size: Schema.Number,
  envelopeFrom: Schema.String,
  envelopeTo: Schema.String,
  receivedAt: Schema.Number,
})
export type InboundJob = typeof InboundJob.Type

export class InboundQueueError extends Schema.TaggedError<InboundQueueError>()("InboundQueueError", {
  cause: Schema.Defect(),
}) {}

export class InboundQueue extends Context.Service<
  InboundQueue,
  { enqueue(job: InboundJob, delaySeconds: number): Effect.Effect<void, InboundQueueError> }
>()("mailyard/InboundQueue") {
  static readonly layer = Layer.effect(
    InboundQueue,
    Effect.gen(function* () {
      const { INBOUND_QUEUE } = yield* Bindings
      return InboundQueue.of({
        enqueue: (job, delaySeconds) =>
          Effect.tryPromise({
            try: () => INBOUND_QUEUE.send(job, { delaySeconds: Math.min(Math.max(delaySeconds, 0), 43200) }),
            catch: (cause) => new InboundQueueError({ cause }),
          }),
      })
    }),
  )
}

export class RawMissing extends Schema.TaggedError<RawMissing>()("RawMissing", { key: Schema.String }) {}
/** The message is filed, but something that follows it (named in `reason`) broke and is tried again. */
export class FollowUpsUnfinished extends Schema.TaggedError<FollowUpsUnfinished>()("FollowUpsUnfinished", {
  reason: Schema.String,
}) {}
export class InboundNotFound extends Schema.TaggedError<InboundNotFound>()("InboundNotFound", {
  id: Schema.String,
}) {}

export type InboundRow = typeof inboundMessages.$inferSelect

export type Outcome =
  | { readonly outcome: "filed"; readonly id: string; readonly mailboxIds: ReadonlyArray<string> }
  | { readonly outcome: "duplicate"; readonly id: string }
  | { readonly outcome: "rejected"; readonly id: string; readonly reason: string }
  | { readonly outcome: "held"; readonly id: string; readonly reason: string }
  | { readonly outcome: "queued"; readonly id: string | null; readonly error: string }
  | { readonly outcome: "consumed"; readonly id: string }

/** A short, log-safe description of why an attempt failed: the tag and message, never the payload. */
export const describeFailure = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  if (error && typeof error === "object" && "_tag" in error) {
    const tagged = error as {
      _tag: string
      reason?: unknown
      message?: unknown
      key?: unknown
      operation?: unknown
    }
    const detail = tagged.reason ?? (tagged.message || (tagged.key ?? tagged.operation))
    return typeof detail === "string" && detail ? `${tagged._tag}: ${detail}` : tagged._tag
  }
  return error instanceof Error ? error.message : String(error)
}

const ledger = (id: string) =>
  Effect.gen(function* () {
    const database = yield* Database
    const row = yield* database.query("inbound.get", (db) =>
      db.select().from(inboundMessages).where(eq(inboundMessages.id, id)).get(),
    )
    if (!row) return yield* new InboundNotFound({ id })
    return row
  })

const update = (id: string, set: SQLiteUpdateSetSource<typeof inboundMessages>) =>
  Effect.gen(function* () {
    const database = yield* Database
    yield* database.query("inbound.update", (db) =>
      db.update(inboundMessages).set(set).where(eq(inboundMessages.id, id)).run(),
    )
  })

/** Records that an attempt didn't file a message, unless an overlapping attempt already did. */
const notFiled = (id: string, status: "held" | "failed", error: string) =>
  Effect.gen(function* () {
    const database = yield* Database
    yield* database.query("inbound.notFiled", (db) =>
      db
        .update(inboundMessages)
        .set({ status, error: error.slice(0, 1000) })
        .where(and(eq(inboundMessages.id, id), ne(inboundMessages.status, "filed")))
        .run(),
    )
  })

/** Creates the ledger row for one envelope recipient, or finds the one a previous attempt made. */
const record = Effect.fn("inbound.record")(function* (job: InboundJob) {
  const database = yield* Database
  const ids = yield* Ids
  const id = `inb_${yield* ids.next}`
  yield* database.query("inbound.insert", (db) =>
    db
      .insert(inboundMessages)
      .values({
        id,
        sha256: job.sha256,
        rawKey: rawKeyOf(job.sha256),
        size: job.size,
        envelopeFrom: job.envelopeFrom,
        envelopeTo: job.envelopeTo.trim().toLowerCase(),
        status: "received",
        receivedAt: job.receivedAt,
      })
      .onConflictDoNothing()
      .run(),
  )
  const row = yield* database.query("inbound.find", (db) =>
    db
      .select()
      .from(inboundMessages)
      .where(
        and(
          eq(inboundMessages.sha256, job.sha256),
          eq(inboundMessages.envelopeTo, job.envelopeTo.trim().toLowerCase()),
        ),
      )
      .get(),
  )
  if (!row) return yield* Effect.die(new Error("inbound ledger row vanished after insert"))
  return row
})

/** Where a parsed message came from: everything a delivery needs besides the parse itself. */
export interface DeliveryMeta {
  readonly id: string
  readonly receivedAt: number
  readonly envelopeFrom: string
  readonly envelopeTo: string
  readonly via: InboundDelivery["via"]
  readonly tag: string | null
  readonly sha256: string
  readonly size: number
}

/** The InboundDelivery a mailbox stores, from a parsed message and where it came from. */
export const deliveryFrom = (meta: DeliveryMeta, parsed: ParsedMessage): InboundDelivery => ({
  id: meta.id,
  receivedAt: meta.receivedAt,
  envelopeFrom: meta.envelopeFrom,
  envelopeTo: meta.envelopeTo,
  via: meta.via,
  tag: meta.tag,
  rawKey: rawKeyOf(meta.sha256),
  bodyKey: bodyKeyOf(meta.sha256),
  size: meta.size,
  messageId: parsed.messageId,
  inReplyTo: parsed.inReplyTo,
  references: parsed.references,
  subject: parsed.subject,
  date: parsed.date,
  from: parsed.from,
  sender: parsed.sender,
  replyTo: parsed.replyTo,
  to: parsed.to,
  cc: parsed.cc,
  snippet: parsed.snippet,
  bodyText: parsed.text.slice(0, BODY_TEXT_LIMIT),
  hasHtml: parsed.html !== null,
  auth: parsed.auth,
  automated: parsed.automated,
  listId: parsed.listId,
  listUnsubscribe: parsed.listUnsubscribe,
  attachments: parsed.attachments.map((a, i) => ({
    id: `${meta.id}_${i}`,
    filename: a.filename,
    mimeType: a.mimeType,
    disposition: a.disposition,
    contentId: a.contentId,
    related: a.related,
    size: a.size,
    sha256: a.sha256,
    r2Key: attachmentKeyOf(a.sha256),
  })),
})

/** Writes a parsed message's attachments (content-addressed) and its body object to R2. */
export const storeParsedParts = (sha256: string, parsed: ParsedMessage) =>
  Effect.gen(function* () {
    const blobs = yield* BlobStore
    for (const attachment of parsed.attachments) {
      yield* blobs.put(attachmentKeyOf(attachment.sha256), attachment.content, attachment.mimeType)
    }
    yield* blobs.put(
      bodyKeyOf(sha256),
      new TextEncoder().encode(
        JSON.stringify({ text: parsed.text, html: parsed.html, headers: parsed.headers }),
      ),
      "application/json",
    )
  })

const toDelivery = (row: InboundRow, resolution: Resolution, parsed: ParsedMessage): InboundDelivery =>
  deliveryFrom(
    {
      id: row.id,
      receivedAt: row.receivedAt,
      envelopeFrom: row.envelopeFrom,
      envelopeTo: row.envelopeTo,
      via: resolution.via,
      tag: resolution.tag,
      sha256: row.sha256,
      size: row.size,
    },
    parsed,
  )

/**
 * Files one ledger row: resolve (once), parse, store bodies and attachments, deliver to every target
 * mailbox not yet holding it, then mark it filed. Every step is idempotent, so any attempt can be
 * repeated after a failure. `atDoor` is true inside `email()`, the only moment a bounce is possible.
 */
/**
 * A mail to `unsubscribe@` (with no real mailbox of that name) carrying a valid token in its subject:
 * the mailto half of List-Unsubscribe. Honoured at once and recorded as consumed, never filed.
 * Anything else at that address falls through to the usual answer for an unknown recipient.
 */
const mailtoUnsubscribe = (row: InboundRow) =>
  Effect.gen(function* () {
    if (row.envelopeTo.trim().toLowerCase().split("@")[0] !== UNSUBSCRIBE_LOCAL) return null
    const raw = yield* (yield* BlobStore).get(row.rawKey)
    if (Option.isNone(raw)) return null
    const parsed = yield* parseMessage(raw.value.body).pipe(Effect.option)
    if (Option.isNone(parsed)) return null
    const token = tokenFromSubject(parsed.value.subject)
    if (!token) return null
    const done = yield* Effect.result(oneClickUnsubscribe(token, "mailto"))
    if (done._tag === "Failure") {
      const tag = (done.failure as { _tag?: string })._tag
      if (tag === "DatabaseError") return yield* Effect.die(done.failure)
      if (tag !== "ContactNotFound") return null
    }
    yield* update(row.id, {
      status: "consumed",
      error: null,
      subject: parsed.value.subject.slice(0, 998),
      fromAddress: parsed.value.from?.address ?? null,
    })
    return { outcome: "consumed", id: row.id } as const
  })

/**
 * A first-run test send arriving at Mailyard's probe address (HAL-3378): its verdicts are recorded
 * on the test and the mail is consumed, never filed. Checked before the recipient is resolved, so
 * a catch-all mailbox doesn't swallow it. Anything else at that address carries on as usual.
 */
const probeArrival = (row: InboundRow) =>
  Effect.gen(function* () {
    if (row.envelopeTo.trim().toLowerCase().split("@")[0] !== PROBE_LOCAL) return null
    const raw = yield* (yield* BlobStore).get(row.rawKey)
    if (Option.isNone(raw)) return null
    const parsed = yield* parseMessage(raw.value.body).pipe(Effect.option)
    if (Option.isNone(parsed)) return null
    const ours = yield* recordProbeArrival({
      envelopeTo: row.envelopeTo,
      headers: parsed.value.headers,
      auth: parsed.value.auth,
      receivedAt: row.receivedAt,
    })
    if (!ours) return null
    yield* update(row.id, {
      status: "consumed",
      error: null,
      subject: parsed.value.subject.slice(0, 998),
      fromAddress: parsed.value.from?.address ?? null,
    })
    return { outcome: "consumed", id: row.id } as const
  })

/**
 * A DMARC aggregate report arriving at `dmarc@<domain>` (HAL-3375): read, stored for the domain's
 * DMARC screen, and consumed, never filed. Checked before the recipient is resolved, so a catch-all
 * mailbox doesn't fill with XML. Mail there that isn't a report carries on as usual.
 */
const dmarcArrival = (row: InboundRow) =>
  Effect.gen(function* () {
    const domain = yield* domainForReportAddress(row.envelopeTo)
    if (!domain) return null
    const raw = yield* (yield* BlobStore).get(row.rawKey)
    if (Option.isNone(raw)) return null
    const parsed = yield* parseMessage(raw.value.body).pipe(Effect.option)
    if (Option.isNone(parsed)) return null
    const candidates = parsed.value.attachments.filter(looksLikeReport)
    let stored = 0
    for (const attachment of candidates.slice(0, 5)) {
      const report = yield* Effect.tryPromise(async () => parseReport(await unpack(attachment.content))).pipe(
        Effect.option,
      )
      if (Option.isNone(report)) continue
      yield* storeReport({ domainId: domain.id, report: report.value, inboundId: row.id })
      stored += 1
    }
    if (stored === 0) return null
    yield* update(row.id, {
      status: "consumed",
      error: null,
      subject: parsed.value.subject.slice(0, 998),
      fromAddress: parsed.value.from?.address ?? null,
    })
    return { outcome: "consumed", id: row.id } as const
  })

/** Keeps a message no attempt can file until a person acts on it, and says so in the alerts. */
const hold = (row: InboundRow, reason: string) =>
  Effect.gen(function* () {
    yield* notFiled(row.id, "held", reason)
    yield* syncInboundAlert({ held: true })
    return { outcome: "held", id: row.id, reason } as const
  })

const file = Effect.fn("inbound.file")(function* (row: InboundRow, atDoor: boolean) {
  yield* update(row.id, { attempts: sql`${inboundMessages.attempts} + 1` })
  if (!row.resolution) {
    const probe = yield* probeArrival(row)
    if (probe) return probe
    const report = yield* dmarcArrival(row)
    if (report) return report
  }

  let resolution = row.resolution
  if (!resolution) {
    const resolved = yield* Effect.result(resolveRecipient(row.envelopeTo))
    if (resolved._tag === "Failure") {
      const failure = resolved.failure
      if (failure._tag !== "Unroutable") return yield* failure
      const consumed = yield* mailtoUnsubscribe(row)
      if (consumed) return consumed
      if (!atDoor) return yield* hold(row, failure.reason)
      yield* update(row.id, { status: "rejected", error: failure.reason })
      return { outcome: "rejected", id: row.id, reason: failure.reason } as const
    }
    resolution = resolved.success
    yield* update(row.id, { resolution })
  }

  const blobs = yield* BlobStore
  const raw = yield* blobs.get(row.rawKey)
  // Neither can come right by itself, so the message is held for a person instead of retried.
  if (Option.isNone(raw))
    return yield* hold(row, describeFailure(Cause.fail(new RawMissing({ key: row.rawKey }))))
  const read = yield* Effect.result(parseMessage(raw.value.body))
  if (read._tag === "Failure") return yield* hold(row, describeFailure(Cause.fail(read.failure)))
  const parsed = read.success

  yield* storeParsedParts(row.sha256, parsed)
  yield* update(row.id, {
    messageId: parsed.messageId,
    inReplyTo: parsed.inReplyTo,
    subject: parsed.subject.slice(0, 998),
    fromAddress: parsed.from?.address ?? null,
  })

  const mailboxes = yield* Mailboxes
  const database = yield* Database
  const delivery = toDelivery(row, resolution, parsed)
  const delivered = [...row.deliveredTo]
  const pending = new Map(
    (yield* database.query("inbound.followUps", (db) =>
      db.select().from(inboundFollowUps).where(eq(inboundFollowUps.inboundId, row.id)).all(),
    )).map((f) => [f.mailboxId, f]),
  )
  const unfinished: Array<string> = []
  for (const mailboxId of resolution.mailboxIds) {
    let work = pending.get(mailboxId)
    if (!delivered.includes(mailboxId)) {
      // Each mailbox files the message its own way: its rules, its sender lists, its spam verdict.
      const plan = yield* planFiling({ mailboxId, parsed, tag: resolution.tag })
      // What follows the filing is written down first, so an attempt that dies after it loses nothing.
      const fresh = work ? false : yield* recordFollowUps(row.id, mailboxId, plan)
      if (!work && !fresh) work = yield* followUpsOf(row.id, mailboxId)
      const result = yield* mailboxes.deliver(
        mailboxId,
        {
          ...delivery,
          spam: { score: plan.spam.score, reasons: plan.spam.reasons },
          rulesMatched: plan.rulesMatched,
        },
        plan.filing,
      )
      // A copy stored by an earlier attempt keeps that attempt's plan. One with no plan on record was
      // stored before plans were, and its follow-ups ran (or didn't) then.
      const kept = result.stored ? plan : work?.plan
      if (kept) work = yield* followUpsFiled(row.id, mailboxId, kept, result)
      else if (fresh) yield* followUpsDone(row.id, mailboxId)
      delivered.push(mailboxId)
      yield* update(row.id, { deliveredTo: [...delivered] })
      // Where it went, for the inbound stats (per mailbox, and spam); a retry rewrites nothing.
      yield* database.query("inbound.deliveryRow", (db) =>
        db
          .insert(inboundDeliveries)
          .values({
            inboundId: row.id,
            mailboxId,
            folder: (kept ?? plan).filing.folder,
            messageId: result.id,
            threadId: result.threadId,
            at: Date.now(),
          })
          .onConflictDoNothing()
          .run(),
      )
    }
    if (!work) continue
    // One mailbox's trouble doesn't keep the message from the others, so it's raised at the end.
    const left = yield* followUp(work, row, resolution, parsed)
    if (left.length === 0) yield* followUpsDone(row.id, mailboxId)
    else unfinished.push(...left.map((step) => `${step} in ${mailboxId}`))
  }
  if (unfinished.length > 0) return yield* new FollowUpsUnfinished({ reason: unfinished.join(", ") })
  yield* update(row.id, { status: "filed", error: null, filedAt: Date.now() })
  return { outcome: "filed", id: row.id, mailboxIds: resolution.mailboxIds } as const
})

/** Writes down what is to be done, unless another attempt has; says whether this one did. */
const recordFollowUps = (inboundId: string, mailboxId: string, plan: FilingPlan) =>
  Effect.gen(function* () {
    const database = yield* Database
    const mine = yield* database.query("inbound.followUpsRecord", (db) =>
      db
        .insert(inboundFollowUps)
        .values({ inboundId, mailboxId, plan })
        .onConflictDoNothing()
        .returning({ id: inboundFollowUps.inboundId })
        .get(),
    )
    return mine !== undefined
  })

const followUpsOf = (inboundId: string, mailboxId: string) =>
  Effect.gen(function* () {
    const database = yield* Database
    return yield* database.query("inbound.followUpsOf", (db) =>
      db
        .select()
        .from(inboundFollowUps)
        .where(and(eq(inboundFollowUps.inboundId, inboundId), eq(inboundFollowUps.mailboxId, mailboxId)))
        .get(),
    )
  })

/** Notes the filed copy, and the plan it was filed under, on the work still to be done for it. */
const followUpsFiled = (
  inboundId: string,
  mailboxId: string,
  plan: FilingPlan,
  filed: { readonly id: string; readonly threadId: string },
) =>
  Effect.gen(function* () {
    const database = yield* Database
    const set = { plan, messageId: filed.id, threadId: filed.threadId }
    return yield* database.query("inbound.followUpsFiled", (db) =>
      db
        .insert(inboundFollowUps)
        .values({ inboundId, mailboxId, ...set })
        .onConflictDoUpdate({ target: [inboundFollowUps.inboundId, inboundFollowUps.mailboxId], set })
        .returning()
        .get(),
    )
  })

const followUpsDone = (inboundId: string, mailboxId: string) =>
  Effect.gen(function* () {
    const database = yield* Database
    yield* database.query("inbound.followUpsDone", (db) =>
      db
        .delete(inboundFollowUps)
        .where(and(eq(inboundFollowUps.inboundId, inboundId), eq(inboundFollowUps.mailboxId, mailboxId)))
        .run(),
    )
  })

/**
 * Everything that follows a filed message in one mailbox, and what is left to retry. Forwards,
 * auto-replies and webhooks carry their own keys, so running them again repeats nothing. The rest is
 * noted in `done` as it finishes.
 */
const followUp = Effect.fn("inbound.followUp")(function* (
  work: typeof inboundFollowUps.$inferSelect,
  row: InboundRow,
  resolution: Resolution,
  parsed: ParsedMessage,
) {
  const { mailboxId, plan } = work
  const messageId = work.messageId ?? row.id
  const threadId = work.threadId ?? ""
  const spam = plan.spam.isSpam || plan.filing.folder === "spam"
  const database = yield* Database
  const done = new Set(work.done)
  const left: Array<string> = []
  const step = <E, R>(name: string, run: Effect.Effect<unknown, E, R>) =>
    run.pipe(
      Effect.catchCause((cause) =>
        Effect.logError(`inbound: ${name} failed for ${row.id} in ${mailboxId}`, cause).pipe(
          Effect.andThen(Effect.sync(() => left.push(name))),
        ),
      ),
    )
  const once = <E, R>(name: string, run: Effect.Effect<unknown, E, R>) =>
    done.has(name)
      ? Effect.void
      : step(
          name,
          run.pipe(
            Effect.andThen(
              Effect.suspend(() =>
                database.query("inbound.followUpsMark", (db) =>
                  db
                    .update(inboundFollowUps)
                    .set({ done: [...done.add(name)] })
                    .where(
                      and(eq(inboundFollowUps.inboundId, row.id), eq(inboundFollowUps.mailboxId, mailboxId)),
                    )
                    .run(),
                ),
              ),
            ),
          ),
        )

  if (plan.rulesMatched.length > 0) yield* once("rule counts", countMatches(plan.rulesMatched))
  yield* step(
    "webhooks",
    emit(
      "mail.received",
      {
        id: row.id,
        mailboxId,
        to: row.envelopeTo,
        via: resolution.via,
        tag: resolution.tag,
        from: parsed.from,
        subject: parsed.subject,
        messageId: parsed.messageId,
        size: row.size,
        attachments: parsed.attachments.filter((a) => !a.related).length,
        auth: { spf: parsed.auth.spf, dkim: parsed.auth.dkim.map((d) => d.result), dmarc: parsed.auth.dmarc },
        folder: plan.filing.folder,
        spam: { score: plan.spam.score, isSpam: plan.spam.isSpam },
        rulesMatched: plan.rulesMatched,
        receivedAt: new Date(row.receivedAt).toISOString(),
      },
      undefined,
      `${row.id}_${mailboxId}_received`,
    ),
  )
  yield* step(
    "rule effects",
    Effect.gen(function* () {
      const results = yield* effectsFor(mailboxId, plan, parsed, row, threadId)
      for (const r of results) if (r.retry) left.push(r.effect)
    }),
  )
  // The mail-events lane (HAL-3306), for Hermes: the message, and a rule's handover if any.
  yield* once(
    "mail events",
    Effect.gen(function* () {
      yield* publishMailEvent({
        type: "message.received",
        mailboxId,
        threadId,
        messageId,
        internetMessageId: parsed.messageId,
        from: parsed.from ? { email: parsed.from.address, name: parsed.from.name } : null,
        to: row.envelopeTo,
        subject: parsed.subject,
        snippet: parsed.snippet,
        folder: plan.filing.folder ?? "inbox",
        spam: plan.spam.isSpam,
        automated: parsed.automated || parsed.listId !== null,
        attachments: parsed.attachments.filter((a) => !a.related).length,
        at: row.receivedAt,
      })
      if (plan.filing.assignee)
        yield* publishMailEvent({
          type: "thread.assigned",
          mailboxId,
          threadId,
          assignee: plan.filing.assignee,
          by: "rule",
        })
    }),
  )
  // Web Push to the people who read this mailbox (HAL-3369), never for spam.
  if (!spam)
    yield* once(
      "notifications",
      notifyNewMail({
        mailboxId,
        threadId,
        messageId,
        from: parsed.from ? (parsed.from.name ?? parsed.from.address) : "(unknown sender)",
        subject: parsed.subject,
        assignee: plan.filing.assignee ?? null,
      }),
    )
  // Automations that start on mail (HAL-3467): never for automated, list or spam mail.
  yield* once(
    "automations",
    fireMailReceived({
      mailboxId,
      mailboxAddress: row.envelopeTo,
      threadId,
      messageId,
      from: parsed.from,
      subject: parsed.subject,
      automated: parsed.automated || parsed.listId !== null,
      spam,
    }),
  )
  // A category label (HAL-3305), when the helper is on: after filing, so a slow model never holds mail
  // back, and never for spam. Labelling twice changes nothing, so it isn't noted.
  if (!spam) yield* categorizeFiled(mailboxId, messageId, parsed)
  return left
})

const countMatches = (rules: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const database = yield* Database
    const now = Date.now()
    // A mailbox has up to 100 rules, more than D1 binds at once.
    for (const chunk of chunksOf([...rules]))
      yield* database.query("inbound.ruleMatches", (db) =>
        db
          .update(mailboxRules)
          .set({ matchCount: sql`${mailboxRules.matchCount} + 1`, lastMatchedAt: now })
          .where(inArray(mailboxRules.id, chunk))
          .run(),
      )
  })

/** Labels a filed message with its category, if the categories helper is on. Never fails the filing. */
const categorizeFiled = (mailboxId: string, messageId: string, parsed: ParsedMessage) =>
  Effect.gen(function* () {
    const assistant = yield* Assistant
    if (assistant.source === "off") return
    const category = yield* categorize({
      mailboxId,
      from: parsed.from ? `${parsed.from.name ?? ""} <${parsed.from.address}>`.trim() : "(unknown)",
      subject: parsed.subject,
      text: parsed.text || parsed.snippet,
      listUnsubscribe: parsed.listUnsubscribe !== null,
    })
    if (!category) return
    const label = yield* callMailbox(mailboxId, (s) => s.ensureLabel(CATEGORY_LABELS[category]))
    yield* callMailbox(mailboxId, (s) => s.updateMessages([messageId], { addLabels: [label.id] }))
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("inbound: could not categorize", cause)))

const effectsFor = (
  mailboxId: string,
  plan: FilingPlan,
  parsed: ParsedMessage,
  row: InboundRow,
  threadId: string,
) =>
  Effect.gen(function* () {
    const database = yield* Database
    const mailbox = yield* database.query("inbound.effectsMailbox", (db) =>
      db.select().from(mailboxes).where(eq(mailboxes.id, mailboxId)).get(),
    )
    if (!mailbox) return []
    const aliases = yield* database.query("inbound.effectsAliases", (db) =>
      db
        .select({ address: mailboxes.address, targets: mailboxes.targets })
        .from(mailboxes)
        .where(inArray(mailboxes.kind, ["alias", "group"]))
        .all(),
    )
    const ownAddresses = [
      mailbox.address,
      ...aliases.filter((a) => a.targets?.includes(mailboxId)).map((a) => a.address),
      row.envelopeTo,
    ]
    const results = yield* runEffects(plan, {
      mailbox,
      ownAddresses,
      parsed,
      envelopeFrom: row.envelopeFrom,
      inboundId: row.id,
      threadId,
    })
    if (results.length > 0)
      yield* Effect.logInfo(`inbound: effects for ${row.id} in ${mailboxId}: ${JSON.stringify(results)}`)
    return results
  })

/** Runs `file` and, when it breaks, records why on the row before passing the failure on. */
const fileRecording = (row: InboundRow, atDoor: boolean) =>
  file(row, atDoor).pipe(
    Effect.tapCause((cause) => notFiled(row.id, "failed", describeFailure(cause)).pipe(Effect.ignore)),
  )

/** Files a stored message, as the queue consumer and a manual reprocess run it. Failures propagate. */
export const ingest = Effect.fn("inbound.ingest")(function* (job: InboundJob) {
  const row = yield* record(job)
  if (row.status === "filed") return { outcome: "duplicate", id: row.id } as const
  return yield* fileRecording(row, false)
})

/**
 * The `email()` path. The raw bytes go to R2 first; if that fails the error propagates, the handler
 * throws, and the sending MTA retries later. Once the raw copy is safe nothing is lost: any failure
 * after it records the row as failed and queues a retry, and the message is accepted.
 */
export const receive = Effect.fn("inbound.receive")(function* (email: {
  readonly envelopeFrom: string
  readonly envelopeTo: string
  readonly raw: Uint8Array
  readonly receivedAt: number
}) {
  const sha256 = yield* Effect.promise(() => sha256Hex(email.raw))
  const blobs = yield* BlobStore
  yield* blobs.put(rawKeyOf(sha256), email.raw, "message/rfc822")
  const job: InboundJob = {
    sha256,
    size: email.raw.byteLength,
    envelopeFrom: email.envelopeFrom,
    envelopeTo: email.envelopeTo,
    receivedAt: email.receivedAt,
  }
  const attempt = Effect.gen(function* () {
    const row = yield* record(job)
    if (row.status === "filed") return { outcome: "duplicate", id: row.id } as Outcome
    // A message bounced before is looked at afresh: its mailbox may exist by now. If not, it bounces again.
    return (yield* fileRecording(row, true)) as Outcome
  })
  const result = yield* Effect.exit(attempt)
  if (result._tag === "Success") return result.value
  const error = describeFailure(result.cause)
  yield* Effect.logWarning(`inbound: filing failed, queued for retry: ${error}`)
  const queue = yield* InboundQueue
  yield* queue.enqueue(job, 30)
  const database = yield* Database
  const row = yield* database
    .query("inbound.find", (db) =>
      db
        .select({ id: inboundMessages.id })
        .from(inboundMessages)
        .where(
          and(
            eq(inboundMessages.sha256, sha256),
            eq(inboundMessages.envelopeTo, email.envelopeTo.trim().toLowerCase()),
          ),
        )
        .get(),
    )
    .pipe(Effect.orElseSucceed(() => undefined))
  return { outcome: "queued", id: row?.id ?? null, error } as Outcome
})

export interface InboundSummary {
  readonly id: string
  readonly status: InboundRow["status"]
  readonly envelopeFrom: string
  readonly envelopeTo: string
  readonly messageId: string | null
  readonly subject: string | null
  readonly fromAddress: string | null
  readonly size: number
  readonly sha256: string
  readonly via: Resolution["via"] | null
  readonly tag: string | null
  readonly mailboxIds: ReadonlyArray<string>
  readonly deliveredTo: ReadonlyArray<string>
  readonly attempts: number
  readonly error: string | null
  readonly receivedAt: number
  readonly filedAt: number | null
}

export const summarize = (row: InboundRow): InboundSummary => ({
  id: row.id,
  status: row.status,
  envelopeFrom: row.envelopeFrom,
  envelopeTo: row.envelopeTo,
  messageId: row.messageId,
  subject: row.subject,
  fromAddress: row.fromAddress,
  size: row.size,
  sha256: row.sha256,
  via: row.resolution?.via ?? null,
  tag: row.resolution?.tag ?? null,
  mailboxIds: row.resolution?.mailboxIds ?? [],
  deliveredTo: row.deliveredTo,
  attempts: row.attempts,
  error: row.error,
  receivedAt: row.receivedAt,
  filedAt: row.filedAt,
})

/** One ledger row, if the caller may read it; another mailbox's row is as missing as one that never was. */
export const getInbound = Effect.fn("inbound.get")(function* (id: string, caller: Caller) {
  const database = yield* Database
  const row = yield* database.query("inbound.readable", (db) =>
    db
      .select()
      .from(inboundMessages)
      .where(and(eq(inboundMessages.id, id), readableInbound(caller)))
      .get(),
  )
  if (!row) return yield* new InboundNotFound({ id })
  return summarize(row)
})

export const listInbound = Effect.fn("inbound.list")(function* (filter: {
  readonly status?: InboundRow["status"] | "undelivered" | undefined
  readonly cursor?: string | undefined
  readonly limit: number
  readonly caller: Caller
}) {
  const database = yield* Database
  const [cursorAt, cursorId] = filter.cursor ? filter.cursor.split(":") : []
  const rows = yield* database.query("inbound.list", (db) =>
    db
      .select()
      .from(inboundMessages)
      .where(
        and(
          readableInbound(filter.caller),
          filter.status === "undelivered"
            ? inArray(inboundMessages.status, ["failed", "held"])
            : filter.status
              ? eq(inboundMessages.status, filter.status)
              : undefined,
          cursorAt && cursorId
            ? or(
                lt(inboundMessages.receivedAt, Number(cursorAt)),
                and(eq(inboundMessages.receivedAt, Number(cursorAt)), lt(inboundMessages.id, cursorId)),
              )
            : undefined,
        ),
      )
      .orderBy(desc(inboundMessages.receivedAt), desc(inboundMessages.id))
      .limit(filter.limit + 1)
      .all(),
  )
  const page = rows.slice(0, filter.limit)
  const last = page.at(-1)
  return {
    messages: page.map(summarize),
    nextCursor: rows.length > filter.limit && last ? `${last.receivedAt}:${last.id}` : null,
  }
})

/**
 * Files a row again now, from its raw copy. A filed row is left alone. A rejected or held row is
 * re-resolved, so a message that bounced or had no mailbox can be filed once the address exists.
 * Never fails on a filing error: the row comes back with the status and error the attempt left.
 */
export const reprocess = Effect.fn("inbound.reprocess")(function* (id: string) {
  const row = yield* ledger(id)
  if (row.status === "filed") return summarize(row)
  const fresh = row.status === "rejected" || row.status === "held" ? { ...row, resolution: null } : row
  if (fresh.resolution === null && row.resolution !== null) yield* update(id, { resolution: null })
  yield* Effect.ignore(fileRecording(fresh, false))
  yield* syncInboundAlert({})
  return summarize(yield* ledger(id))
})

export { Unroutable }
