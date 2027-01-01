import { and, desc, eq } from "drizzle-orm"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { Bindings } from "../Bindings.ts"
import { type ImportFolderProgress, mailboxes, mailboxImports } from "../db/schema.ts"
import { raiseAlert } from "../domain/alerts.ts"
import { SecretBox } from "../domain/webhooks.ts"
import { ImapClient, type Transport } from "../imap/client.ts"
import { tlsTransport } from "../imap/transport.ts"
import { parseMessage, sha256Hex } from "../inbound/parse.ts"
import { deliveryFrom, rawKeyOf, storeParsedParts } from "../inbound/pipeline.ts"
import { BlobStore } from "../kit/index.ts"
import { callMailbox } from "../mail/rpc.ts"
import type { Folder } from "../mailbox/types.ts"
import { Database } from "../services/Database.ts"
import { type DraftFacts, type Filing, gmailFiling, gmailLabels, readFiling } from "./filing.ts"
import { mapFolder } from "./folders.ts"
import { mboxMessage } from "./mbox.ts"
import { importView } from "./view.ts"

/**
 * Batch limits for one Workflow step: a step reconnects, fetches the batch and files it.
 *
 * Measured on 2026-10-17 (spike S5, HAL-3118) against mail.spacemail.com:993 from the deployed Worker,
 * importing 51 messages (2 batches):
 * - a 50-message batch took 17 s of wall time;
 * - the whole run used 215 ms of CPU (Workers observability).
 * The work is I/O-bound at about 4 ms of CPU a message, so CPU is nowhere near the 30 s step limit.
 * What bounds a batch is the wall time a retry repeats, and memory (10 MiB per fetch).
 */
export const IMPORT_BATCH = { maxMessages: 50, maxBytes: 10 * 1024 * 1024 } as const
/** UIDs per size-only FETCH while planning, to keep each response small. */
const PLAN_FETCH_CHUNK = 500

export class ImportNotFound extends Schema.TaggedError<ImportNotFound>()("ImportNotFound", {
  id: Schema.String,
}) {}
export class ImportFailed extends Schema.TaggedError<ImportFailed>()("ImportFailed", {
  message: Schema.String,
}) {}

/** Opens IMAP connections: TLS through Workers `connect()` on Cloudflare; a scripted server in tests. */
export class ImapConnector extends Context.Service<
  ImapConnector,
  { open(host: string, port: number): Effect.Effect<Transport, ImportFailed> }
>()("mailyard/ImapConnector") {
  static readonly layer = Layer.succeed(
    ImapConnector,
    ImapConnector.of({
      open: (host, port) =>
        Effect.tryPromise({
          try: () => tlsTransport(host, port),
          catch: (cause) =>
            new ImportFailed({
              message: `Could not connect to ${host}:${port}: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
        }),
    }),
  )
}

type ImportRow = typeof mailboxImports.$inferSelect

/** A batch: UIDs of one IMAP folder, or byte ranges of an mbox file. */
type Batch =
  | { readonly uids: ReadonlyArray<number> }
  | { readonly ranges: ReadonlyArray<{ readonly offset: number; readonly length: number }> }

interface Plan {
  readonly folders: ReadonlyArray<ImportFolderProgress & { readonly batchList: ReadonlyArray<Batch> }>
}

const planKey = (importId: string) => `imports/${importId}/plan.json`

const loadImport = (id: string) =>
  Effect.gen(function* () {
    const database = yield* Database
    const row = yield* database.query("imports.find", (db) =>
      db.select().from(mailboxImports).where(eq(mailboxImports.id, id)).get(),
    )
    if (!row) return yield* new ImportNotFound({ id })
    return row
  })

const saveImport = (id: string, set: Partial<typeof mailboxImports.$inferInsert>) =>
  Effect.gen(function* () {
    const database = yield* Database
    yield* database.query("imports.update", (db) =>
      db.update(mailboxImports).set(set).where(eq(mailboxImports.id, id)).run(),
    )
  })

const errorText = (e: unknown) =>
  e instanceof Error
    ? e.message
    : typeof e === "object" && e && "message" in e
      ? String(e.message)
      : String(e)

/** Connects and logs in. The password is unsealed only here, inside the step that needs it. */
const connect = Effect.fn("imports.connect")(function* (row: ImportRow) {
  if (!row.host || !row.username || !row.secretCiphertext)
    return yield* new ImportFailed({ message: "This import has no IMAP credentials left." })
  const password = yield* (yield* SecretBox).open(row.secretCiphertext)
  const transport = yield* (yield* ImapConnector).open(row.host, row.port ?? 993)
  const client = new ImapClient(transport)
  yield* Effect.tryPromise({
    try: async () => {
      await client.greet()
      await client.login(row.username as string, password)
    },
    catch: (e) => new ImportFailed({ message: `IMAP login failed: ${errorText(e)}` }),
  })
  return client
})

const imap = <A>(what: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (e) => new ImportFailed({ message: `IMAP ${what}: ${errorText(e)}` }),
  })

/** Splits items into batches no larger than IMPORT_BATCH by count and by bytes. */
const batchBySize = <T>(items: ReadonlyArray<T>, size: (t: T) => number) => {
  const batches: Array<Array<T>> = []
  let current: Array<T> = []
  let bytes = 0
  for (const item of items) {
    const n = size(item)
    if (
      current.length > 0 &&
      (current.length >= IMPORT_BATCH.maxMessages || bytes + n > IMPORT_BATCH.maxBytes)
    ) {
      batches.push(current)
      current = []
      bytes = 0
    }
    current.push(item)
    bytes += n
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/** For a catch-up: where the last complete import from the same account and mailbox got to. */
const previousProgress = Effect.fn("imports.previous")(function* (row: ImportRow) {
  const database = yield* Database
  const last = yield* database.query("imports.previous", (db) =>
    db
      .select({
        id: mailboxImports.id,
        finishedAt: mailboxImports.finishedAt,
        progress: mailboxImports.progress,
      })
      .from(mailboxImports)
      .where(
        and(
          eq(mailboxImports.mailboxId, row.mailboxId),
          eq(mailboxImports.source, "imap"),
          eq(mailboxImports.status, "complete"),
          eq(mailboxImports.host, row.host ?? ""),
          eq(mailboxImports.username, row.username ?? ""),
        ),
      )
      .orderBy(desc(mailboxImports.createdAt))
      .get(),
  )
  return {
    id: last?.id ?? null,
    finishedAt: last?.finishedAt ?? null,
    folders: new Map((last?.progress ?? []).map((p) => [p.raw, p])),
  }
})

/** Scans an mbox stream for message boundaries without holding the file in memory. */
const scanMbox = async (stream: ReadableStream<Uint8Array>) => {
  const fromLines: Array<{ readonly start: number; readonly body: number }> = []
  let offset = 0
  let atLineStart = true
  let probe = "" // the start of the current line, up to 5 bytes, to recognise "From "
  let lineStart = 0
  let pendingFrom = -1
  const reader = stream.getReader()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    for (let i = 0; i < value.length; i++) {
      const b = value[i] as number
      const position = offset + i
      if (atLineStart) {
        lineStart = position
        probe = ""
        atLineStart = false
      }
      if (probe.length < 5) {
        probe += String.fromCharCode(b)
        if (probe === "From ") pendingFrom = lineStart
      }
      if (b === 0x0a) {
        if (pendingFrom >= 0) {
          fromLines.push({ start: pendingFrom, body: position + 1 })
          pendingFrom = -1
        }
        atLineStart = true
      }
    }
    offset += value.length
  }
  return fromLines.map((f, k) => {
    const next = fromLines[k + 1]?.start ?? offset
    // The blank line before the next From line is the separator, not the message.
    const length = Math.max(0, next - f.body - 1)
    return { offset: f.body, length }
  })
}

/**
 * The first step: works out what to import and in which batches, and stores the plan in R2 (it can be
 * larger than a step's result may be). For IMAP: every importable folder, from UID 1, or for a
 * catch-up from where the last import from the same account stopped (unless UIDVALIDITY changed).
 */
export const planImport = Effect.fn("imports.plan")(function* (importId: string) {
  const row = yield* loadImport(importId)
  if (row.status === "cancelled") return { folders: [], batches: 0, source: row.source }
  yield* saveImport(importId, { status: "running", error: null })
  const folders: Array<Plan["folders"][number]> = []
  if (row.source === "imap") {
    const client = yield* connect(row)
    const last = row.mode === "catchup" ? yield* previousProgress(row) : null
    const previous = last?.folders ?? new Map<string, ImportFolderProgress>()
    // A catch-up says what it continues from, so the screen can say "arrived since …".
    if (last?.id) yield* saveImport(importId, { catchupOf: last.id, since: last.finishedAt })
    const listed = yield* imap("LIST", () => client.list())
    for (const f of listed) {
      const mapping = mapFolder(f.name, f.flags)
      if (mapping.skip) continue
      if (row.folders && !row.folders.some((name) => name === f.name || name === f.raw)) continue
      // A retry of failed messages fetches exactly those UIDs, and only in folders that had some.
      const retryUids = row.uids ? (row.uids[f.raw] ?? row.uids[f.name]) : undefined
      if (row.uids && !retryUids?.length) continue
      const info = yield* imap(`EXAMINE ${f.name}`, () => client.examine(f))
      const before = previous.get(f.raw)
      const from = before && before.uidValidity === info.uidValidity ? before.lastUid + 1 : 1
      const uids = retryUids
        ? [...retryUids]
        : info.exists === 0
          ? []
          : yield* imap(`UID SEARCH ${f.name}`, () => client.searchUids(from))
      const sized: Array<{ uid: number; size: number }> = []
      for (let i = 0; i < uids.length; i += PLAN_FETCH_CHUNK) {
        const chunk = yield* imap(`UID FETCH sizes ${f.name}`, () =>
          client.fetch(uids.slice(i, i + PLAN_FETCH_CHUNK), { body: false }),
        )
        for (const m of chunk) sized.push({ uid: m.uid, size: m.size ?? 0 })
      }
      const batchList = batchBySize(sized, (m) => m.size).map((b) => ({ uids: b.map((m) => m.uid) }))
      folders.push({
        name: f.name,
        raw: f.raw,
        folder: mapping.folder,
        label: mapping.label,
        uidValidity: info.uidValidity,
        source: sized.length,
        imported: 0,
        duplicates: 0,
        failed: 0,
        skipped: 0,
        lastUid: before && before.uidValidity === info.uidValidity ? before.lastUid : 0,
        batches: batchList.length,
        batchesDone: 0,
        batchList,
      })
    }
    yield* Effect.promise(() => client.logout())
  } else {
    if (!row.objectKey) return yield* new ImportFailed({ message: "This mbox import names no file." })
    const { STORE } = yield* Bindings
    const object = yield* Effect.tryPromise({
      try: () => STORE.get(row.objectKey as string),
      catch: (e) => new ImportFailed({ message: `Reading the mbox: ${errorText(e)}` }),
    })
    if (!object) return yield* new ImportFailed({ message: `No mbox at ${row.objectKey}.` })
    const ranges = yield* Effect.promise(() => scanMbox(object.body))
    const batchList = batchBySize(ranges, (r) => r.length).map((b) => ({ ranges: b }))
    folders.push({
      name: "mbox",
      raw: "mbox",
      folder: "inbox",
      label: null,
      uidValidity: null,
      source: ranges.length,
      imported: 0,
      duplicates: 0,
      failed: 0,
      skipped: 0,
      lastUid: 0,
      batches: batchList.length,
      batchesDone: 0,
      batchList,
    })
  }
  yield* (yield* BlobStore).put(
    planKey(importId),
    new TextEncoder().encode(JSON.stringify({ folders } satisfies Plan)),
    "application/json",
  )
  yield* saveImport(importId, { progress: folders.map(({ batchList: _, ...p }) => p), startedAt: Date.now() })
  yield* notifyProgress(importId)
  return {
    folders: folders.map((f) => ({ name: f.name, batches: f.batches, source: f.source })),
    batches: folders.reduce((n, f) => n + f.batches, 0),
    source: row.source,
  }
})

/** IMAP flags for how a message in an mbox was marked. */
const flagsOf = (m: Pick<Filing, "seen" | "starred"> & { readonly answered?: boolean }) => [
  ...(m.seen ? ["\\Seen"] : []),
  ...(m.starred ? ["\\Flagged"] : []),
  ...(m.answered ? ["\\Answered"] : []),
]

type Outcome = "imported" | "duplicates" | "failed"

/**
 * Files one message into the mailbox: raw to R2 first (so nothing is lost), then parsed and delivered
 * under a content-derived id, so a repeated batch stores nothing twice. A Message-ID the mailbox already
 * holds is a duplicate; the copy's folder label is added to the message already there.
 */
export const fileImported = Effect.fn("imports.file")(function* (input: {
  readonly mailboxId: string
  readonly mailboxAddress: string
  readonly raw: Uint8Array
  readonly folder: Folder
  readonly labelIds: ReadonlyArray<string>
  readonly flags: ReadonlyArray<string>
  readonly receivedAt: number | null
}) {
  const sha256 = yield* Effect.promise(() => sha256Hex(input.raw))
  const id = `imp_${sha256.slice(0, 32)}`
  yield* (yield* BlobStore).put(rawKeyOf(sha256), input.raw, "message/rfc822")
  const parsed = yield* Effect.result(parseMessage(input.raw))
  if (parsed._tag === "Failure") return { outcome: "failed" as Outcome, reason: parsed.failure.reason }
  const message = parsed.success
  if (message.messageId) {
    const holder = yield* callMailbox(input.mailboxId, (s) => s.messageIdHolder(message.messageId as string))
    if (holder) {
      // Already here (the same message filed in another folder, or a re-run batch): it gains this
      // folder's label rather than a second copy.
      if (input.labelIds.length)
        yield* callMailbox(input.mailboxId, (s) => s.addLabelsToMessage(holder, input.labelIds))
      return { outcome: "duplicates" as Outcome, reason: null }
    }
  }
  yield* storeParsedParts(sha256, message)
  const flags = new Set(input.flags.map((f) => f.toLowerCase()))
  const delivery = deliveryFrom(
    {
      id,
      receivedAt: input.receivedAt ?? message.date ?? Date.now(),
      envelopeFrom: message.from?.address ?? "",
      envelopeTo: input.mailboxAddress,
      via: "mailbox",
      tag: null,
      sha256,
      size: input.raw.byteLength,
    },
    message,
  )
  const result = yield* callMailbox(input.mailboxId, (s) =>
    s.deliver(delivery, {
      folder: input.folder,
      labelIds: input.labelIds,
      seen: flags.has("\\seen") || input.folder === "sent",
      starred: flags.has("\\flagged"),
      answered: flags.has("\\answered"),
    }),
  )
  return { outcome: (result.stored ? "imported" : "duplicates") as Outcome, reason: null }
})

/**
 * Puts back a draft from an export, as an unsent draft. Its id comes from the mailbox and the draft's old
 * id, so a repeated batch, or the same file again, adds it once.
 */
const fileDraft = Effect.fn("imports.fileDraft")(function* (
  mailbox: { readonly id: string; readonly address: string },
  raw: Uint8Array,
  facts: DraftFacts,
) {
  const key = yield* Effect.promise(() => sha256Hex(new TextEncoder().encode(`${mailbox.id}:${facts.id}`)))
  const id = `drf_r${key.slice(0, 27)}`
  // The draft itself may still be here, when a mailbox's export is put back into the same mailbox.
  for (const known of [id, facts.id]) {
    if (yield* callMailbox(mailbox.id, (s) => s.draft(known)))
      return { outcome: "duplicates" as Outcome, reason: null }
  }
  const attachments: Array<{ key: string; filename: string; mimeType: string; size: number }> = []
  if (facts.attachments.length > 0) {
    const parsed = yield* Effect.result(parseMessage(raw))
    if (parsed._tag === "Failure") return { outcome: "failed" as Outcome, reason: parsed.failure.reason }
    const files = parsed.success.attachments
    if (files.length !== facts.attachments.length)
      return { outcome: "failed" as Outcome, reason: "A draft's files couldn't be read." }
    for (const [n, a] of facts.attachments.entries()) {
      const content = files[n]?.content ?? new Uint8Array()
      // Named for this draft: deleting it deletes its uploads, which no other draft may share.
      const blobKey = `upl/${mailbox.id}/${id}-${n}`
      yield* (yield* BlobStore).put(blobKey, content, a.mimeType)
      attachments.push({ key: blobKey, ...a, size: content.byteLength })
    }
  }
  const { stored } = yield* callMailbox(mailbox.id, (s) =>
    s.restoreDraft(
      id,
      {
        // Another mailbox's address isn't one this one may send from: it goes from its own.
        from: facts.from === mailbox.address ? facts.from : null,
        to: facts.to,
        cc: facts.cc,
        bcc: facts.bcc,
        subject: facts.subject,
        bodyText: facts.bodyText,
        bodyHtml: facts.bodyHtml,
        attachments,
        inReplyTo: facts.inReplyTo,
        references: facts.references,
        replyMode: facts.replyMode,
      },
      facts.sourceMessageId,
    ),
  )
  return { outcome: (stored ? "imported" : "duplicates") as Outcome, reason: null }
})

/** One batch, one step: reconnect, fetch, file each message, and record progress. */
export const runBatch = Effect.fn("imports.batch")(function* (
  importId: string,
  folderIndex: number,
  batchIndex: number,
) {
  const row = yield* loadImport(importId)
  if (row.status === "cancelled")
    return { imported: 0, duplicates: 0, failed: 0, skipped: true, paused: false }
  // Paused: do nothing; the Workflow waits for the resume event and asks again.
  if (row.status === "paused") return { imported: 0, duplicates: 0, failed: 0, skipped: false, paused: true }
  const blob = yield* (yield* BlobStore).get(planKey(importId))
  if (Option.isNone(blob)) return yield* new ImportFailed({ message: "The import plan is missing." })
  const plan = JSON.parse(new TextDecoder().decode(blob.value.body)) as Plan
  const folder = plan.folders[folderIndex]
  const batch = folder?.batchList[batchIndex]
  if (!folder || !batch)
    return yield* new ImportFailed({ message: `No batch ${folderIndex}.${batchIndex} in the plan.` })
  const database = yield* Database
  const mailbox = yield* database.query("imports.mailbox", (db) =>
    db.select().from(mailboxes).where(eq(mailboxes.id, row.mailboxId)).get(),
  )
  if (!mailbox) return yield* new ImportFailed({ message: "The mailbox no longer exists." })
  const labelIds = folder.label
    ? [(yield* callMailbox(row.mailboxId, (s) => s.ensureLabel(folder.label as string))).id]
    : []
  const counts = { imported: 0, duplicates: 0, failed: 0, skipped: 0 }
  const failedUids: Array<number> = []
  let lastError: string | null = null
  let lastUid = folder.lastUid
  const tally = (r: { readonly outcome: Outcome; readonly reason: string | null }) =>
    Effect.sync(() => {
      counts[r.outcome]++
      if (r.outcome === "failed") lastError = r.reason ?? "The message couldn't be read."
    })
  const file = (
    raw: Uint8Array,
    flags: ReadonlyArray<string>,
    receivedAt: number | null,
    place: { readonly folder: Folder; readonly labelIds: ReadonlyArray<string> } = {
      folder: folder.folder as Folder,
      labelIds,
    },
  ) =>
    fileImported({
      mailboxId: row.mailboxId,
      mailboxAddress: mailbox.address,
      raw,
      ...place,
      flags,
      receivedAt,
    }).pipe(Effect.tap(tally))
  const known = new Map<string, string>()
  const labelsNamed = (names: ReadonlyArray<string>) =>
    Effect.forEach(
      names.filter((n) => n.trim()),
      (name) =>
        Effect.gen(function* () {
          const id = known.get(name) ?? (yield* callMailbox(row.mailboxId, (s) => s.ensureLabel(name))).id
          known.set(name, id)
          return id
        }),
    )
  /** A message from an mbox goes where the file says it was: a Mailyard export, or Google Takeout. */
  const fileFromMbox = (bytes: Uint8Array) =>
    Effect.gen(function* () {
      const { filing, raw } = yield* readFiling(bytes)
      if (filing?.draft) return yield* fileDraft(mailbox, raw, filing.draft).pipe(Effect.tap(tally))
      const gmail = filing ? null : gmailLabels(raw)
      const from = filing ?? (gmail === null ? null : gmailFiling(gmail))
      if (!from) return yield* file(raw, [], null)
      // As with IMAP, other services' drafts aren't imported.
      if (from.folder === "drafts" || ("draft" in from && from.draft === true)) {
        counts.skipped++
        return
      }
      return yield* file(raw, flagsOf(from), "receivedAt" in from ? from.receivedAt : null, {
        folder: from.folder,
        labelIds: yield* labelsNamed(from.labels),
      })
    })
  if ("uids" in batch) {
    const client = yield* connect(row)
    yield* imap(`EXAMINE ${folder.name}`, () =>
      client.examine({ name: folder.name, raw: folder.raw, delimiter: null, flags: [] }),
    )
    const messages = yield* imap(`UID FETCH ${folder.name}`, () => client.fetch(batch.uids, { body: true }))
    // A UID the search found but the fetch didn't return was expunged meanwhile: nothing to import.
    counts.skipped += batch.uids.filter((uid) => !messages.some((m) => m.uid === uid)).length
    for (const m of messages) {
      // \Deleted messages are waiting to be expunged on the source; they aren't part of the mailbox.
      if (m.flags.some((f) => f.toLowerCase() === "\\deleted")) {
        counts.skipped++
        lastUid = Math.max(lastUid, m.uid)
        continue
      }
      if (!m.body) {
        counts.failed++
        failedUids.push(m.uid)
        lastError = "The server returned no body for this message."
        continue
      }
      const before = counts.failed
      yield* file(m.body, m.flags, m.internalDate)
      if (counts.failed > before) failedUids.push(m.uid)
      lastUid = Math.max(lastUid, m.uid)
    }
    yield* Effect.promise(() => client.logout())
  } else {
    const { STORE } = yield* Bindings
    for (const range of batch.ranges) {
      const part = yield* Effect.tryPromise({
        try: async () => {
          const object = await STORE.get(row.objectKey as string, {
            range: { offset: range.offset, length: range.length },
          })
          return object ? new Uint8Array(await object.arrayBuffer()) : null
        },
        catch: (e) => new ImportFailed({ message: `Reading the mbox: ${errorText(e)}` }),
      })
      if (!part) {
        counts.failed++
        lastError = "The mbox file ended before this message."
        continue
      }
      yield* fileFromMbox(mboxMessage(part))
    }
  }
  // Steps run one at a time, so progress is read, updated and written without a race.
  const current = yield* loadImport(importId)
  const progress = (current.progress ?? []).map((p, i) =>
    i === folderIndex
      ? {
          ...p,
          imported: p.imported + counts.imported,
          duplicates: p.duplicates + counts.duplicates,
          failed: p.failed + counts.failed,
          skipped: p.skipped + counts.skipped,
          lastUid: Math.max(p.lastUid, lastUid),
          batchesDone: p.batchesDone + 1,
          failedUids: [...(p.failedUids ?? []), ...failedUids].slice(0, 1000),
          lastError: lastError ?? p.lastError ?? null,
        }
      : p,
  )
  yield* saveImport(importId, { progress })
  yield* notifyProgress(importId)
  return { ...counts, skipped: false, paused: false }
})

/**
 * Pushes the import's progress to the mailbox's live socket (`import.progress`), so an open import
 * screen moves without polling. A socket hiccup never fails the batch.
 */
export const notifyProgress = (importId: string) =>
  Effect.gen(function* () {
    const row = yield* loadImport(importId)
    const view = importView(row)
    yield* callMailbox(row.mailboxId, (s) =>
      s.notify({
        type: "import.progress",
        importId,
        status: view.status,
        totals: view.totals,
        ratePerMinute: view.ratePerMinute,
        etaAt: view.etaAt,
        folders: view.folders.map((f) => ({
          name: f.name,
          source: f.source,
          imported: f.imported,
          duplicates: f.duplicates,
          failed: f.failed,
          skipped: f.skipped,
          lastError: f.lastError ?? null,
        })),
      }),
    )
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning(`imports: no progress frame for ${importId}`, cause)),
  )

/** The last step: the import is complete and its credentials are wiped. */
export const finishImport = Effect.fn("imports.finish")(function* (importId: string) {
  const row = yield* loadImport(importId)
  if (row.status === "cancelled") {
    yield* saveImport(importId, { secretCiphertext: null })
    return row.progress ?? []
  }
  yield* saveImport(importId, {
    status: "complete",
    secretCiphertext: null,
    finishedAt: Date.now(),
    error: null,
  })
  yield* (yield* BlobStore).delete(planKey(importId))
  yield* notifyProgress(importId)
  return row.progress ?? []
})

/** When a step gave up: the import failed, and its credentials are wiped all the same. */
export const failImport = Effect.fn("imports.fail")(function* (importId: string, message: string) {
  yield* saveImport(importId, {
    status: "failed",
    error: message.slice(0, 1000),
    secretCiphertext: null,
    finishedAt: Date.now(),
  })
  yield* raiseAlert({
    key: `import_failed:${importId}`,
    kind: "import_failed",
    severity: "warning",
    title: "A mailbox import failed",
    detail: message.slice(0, 500),
    subject: { type: "mailbox_import", id: importId },
  })
  yield* notifyProgress(importId)
})
