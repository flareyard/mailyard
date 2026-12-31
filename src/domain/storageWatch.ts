import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { Bindings } from "../Bindings.ts"
import { BlobStore, Sender } from "../kit/index.ts"
import { Database, type DatabaseError } from "../services/Database.ts"
import { storageAlertEmails } from "./alertChannels.ts"
import { raiseAlert } from "./alerts.ts"
import { parseParty } from "./outbox.ts"

/**
 * Notices when the database stops saving, and tells the owner without it. A full D1 account answers
 * every read and refuses every write, so the app looks well while received mail can't be filed and no
 * alert can be raised. What this needs to remember lives in R2, and its email goes straight to the
 * sender instead of through the outbox.
 */

/** Present while the database refuses writes. */
export const TROUBLE_KEY = "system/storage-trouble.json"
/** Who to tell, kept for the day the database can't be read either. */
export const CONTACTS_KEY = "system/storage-contacts.json"
const REMIND_EVERY = 24 * 3_600_000

const Trouble = Schema.Struct({
  since: Schema.Number,
  /** When the owner was last told; null until an email has gone out. */
  notifiedAt: Schema.NullOr(Schema.Number),
})
const Contacts = Schema.Array(Schema.String)

/** What D1 said, from the bottom of the error: drizzle and Effect both wrap it. */
export const databaseReason = (error: DatabaseError) => {
  let at: unknown = error.cause
  while (at instanceof Error && at.cause instanceof Error) at = at.cause
  return (at instanceof Error ? at.message : String(at)).slice(0, 300)
}

const readJson = <A>(key: string, schema: Schema.Codec<A, unknown>) =>
  Effect.gen(function* () {
    const blob = yield* (yield* BlobStore).get(key)
    if (Option.isNone(blob)) return Option.none<A>()
    return Schema.decodeUnknownOption(Schema.fromJsonString(schema))(
      new TextDecoder().decode(blob.value.body),
    )
  })
const writeJson = (key: string, value: unknown) =>
  Effect.gen(function* () {
    yield* (yield* BlobStore).put(key, new TextEncoder().encode(JSON.stringify(value)), "application/json")
  })

const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

/** Mails each address directly. True when at least one went out. */
const tell = (to: ReadonlyArray<string>, subject: string, paragraphs: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const env = yield* Bindings
    const from = env.MAILYARD_SYSTEM_FROM ?? env.DEFAULT_FROM
    if (!from || to.length === 0) {
      yield* Effect.logError(`storage: nobody to tell (${from ? "no address" : "no sender"} set): ${subject}`)
      return false
    }
    const party = parseParty(from)
    const sender = yield* Sender
    let sent = false
    for (const email of to) {
      const result = yield* Effect.exit(
        sender.send({
          from: party.name ? { email: party.email, name: party.name } : { email: party.email },
          to: [{ email }],
          subject,
          text: `${paragraphs.join("\n\n")}\n`,
          html: paragraphs.map((p) => `<p>${esc(p)}</p>`).join(""),
        }),
      )
      if (result._tag === "Success") sent = true
      else yield* Effect.logError("storage: could not email an address", result.cause)
    }
    return sent
  })

/** Runs first in the hourly cron. `failing` while the database refuses writes. */
export const watchStorage = Effect.fn("storage.watch")(function* (now = Date.now()) {
  const database = yield* Database
  const trouble = Option.getOrNull(yield* readJson(TROUBLE_KEY, Trouble))
  const probe = yield* Effect.result(database.writeProbe)
  const current = yield* storageAlertEmails().pipe(Effect.orElseSucceed(() => null))
  const known = Option.getOrElse(yield* readJson(CONTACTS_KEY, Contacts), () => [] as ReadonlyArray<string>)
  const to = current ?? known
  if (current && JSON.stringify(current) !== JSON.stringify(known)) yield* writeJson(CONTACTS_KEY, current)

  if (probe._tag === "Failure") {
    const reason = databaseReason(probe.failure)
    yield* Effect.logError(`storage: the database refuses writes: ${reason}`)
    const since = trouble?.since ?? now
    let notifiedAt = trouble?.notifiedAt ?? null
    // Remembered before the email, so its start is right even if the email fails.
    if (!trouble) yield* writeJson(TROUBLE_KEY, { since, notifiedAt })
    if (notifiedAt === null || now - notifiedAt >= REMIND_EVERY) {
      const sent = yield* tell(to, "[critical] Mailyard can't save anything", [
        `Since ${new Date(since).toUTCString()}, Mailyard's database (Cloudflare D1) has refused to save. It answered: ${reason}`,
        "Mail that arrives is stored safely but doesn't reach any mailbox, and sending may fail. If the message above says storage is full, free space in D1 or raise the account's limit in the Cloudflare dashboard.",
        "Once saving works again, Mailyard files the waiting mail by itself and writes to you.",
      ])
      if (sent) {
        notifiedAt = now
        yield* writeJson(TROUBLE_KEY, { since, notifiedAt })
      }
    }
    return "failing" as const
  }

  if (trouble) {
    const span = `from ${new Date(trouble.since).toUTCString()} to ${new Date(now).toUTCString()}`
    yield* raiseAlert({
      key: "storage_failed",
      kind: "storage_failed",
      severity: "info",
      title: "The database refused to save for a while",
      detail: `It did ${span}. Mail that arrived then is being filed now.`,
    })
    if (trouble.notifiedAt !== null)
      yield* tell(to, "Mailyard is saving again", [
        `Mailyard's database refused to save ${span}. It works again, and the mail that arrived meanwhile is being filed now.`,
      ])
    yield* (yield* BlobStore).delete(TROUBLE_KEY)
  }
  return "ok" as const
})
