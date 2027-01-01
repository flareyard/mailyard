import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

/**
 * How a message was filed, carried in an mbox so an export can be restored: a header Mailyard writes
 * above the message and takes off again when it reads the file, so the original's bytes don't change.
 * The value is base64 JSON, folded. Other mail apps ignore it.
 *
 * It's only read as the very first header. Whatever delivered a message wrote its own headers above the
 * sender's, so a sender can't file their own mail by including one.
 */
const NAME = "X-Mailyard-Filing"

const PartySchema = Schema.Struct({ name: Schema.NullOr(Schema.String), address: Schema.String })

/** A draft as it was. Its files travel in the message below the header, in this order. */
const DraftFacts = Schema.Struct({
  id: Schema.String,
  from: Schema.NullOr(Schema.String),
  to: Schema.Array(PartySchema),
  cc: Schema.Array(PartySchema),
  bcc: Schema.Array(PartySchema),
  subject: Schema.String,
  bodyText: Schema.String,
  bodyHtml: Schema.NullOr(Schema.String),
  attachments: Schema.Array(Schema.Struct({ filename: Schema.String, mimeType: Schema.String })),
  inReplyTo: Schema.NullOr(Schema.String),
  references: Schema.Array(Schema.String),
  replyMode: Schema.NullOr(Schema.Literals(["reply", "replyAll", "forward"])),
  /** The Message-ID of the message it answers or forwards: ids change when a mailbox is restored. */
  sourceMessageId: Schema.NullOr(Schema.String),
})
export type DraftFacts = typeof DraftFacts.Type

const Filing = Schema.Struct({
  folder: Schema.Literals(["inbox", "archive", "sent", "trash", "spam", "drafts"]),
  seen: Schema.Boolean,
  starred: Schema.Boolean,
  answered: Schema.Boolean,
  labels: Schema.Array(Schema.String),
  receivedAt: Schema.Number,
  draft: Schema.optional(DraftFacts),
})
export type Filing = typeof Filing.Type

const enc = new TextEncoder()
const dec = new TextDecoder()
const CRLF = "\r\n"

/** The header line(s) for a filing, ready to go above a message. */
export const filingHeader = (filing: Filing) => {
  let binary = ""
  for (const b of enc.encode(JSON.stringify(filing))) binary += String.fromCharCode(b)
  return enc.encode(`${NAME}:${btoa(binary).replace(/.{1,72}/g, ` $&${CRLF}`)}`)
}

export const withFiling = (raw: Uint8Array, filing: Filing) => {
  const header = filingHeader(filing)
  const out = new Uint8Array(header.length + raw.length)
  out.set(header)
  out.set(raw, header.length)
  return out
}

const decodeFiling = Schema.decodeUnknownEffect(Filing)

/** The end of the header that starts at 0, its folded lines included. */
const headerEnd = (raw: Uint8Array) => {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0x0a && raw[i + 1] !== 0x20 && raw[i + 1] !== 0x09) return i + 1
  }
  return raw.length
}

/** Takes the filing off the top of a message. Without one, or with one that can't be read, it's null. */
export const readFiling = (raw: Uint8Array) =>
  Effect.gen(function* () {
    const none = { filing: null, raw }
    if (!dec.decode(raw.subarray(0, NAME.length + 1)).startsWith(`${NAME}:`)) return none
    const end = headerEnd(raw)
    const value = dec.decode(raw.subarray(NAME.length + 1, end)).replace(/\s+/g, "")
    const filing = yield* Effect.try(
      () => JSON.parse(dec.decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)))) as unknown,
    ).pipe(Effect.flatMap(decodeFiling), Effect.option)
    return Option.isSome(filing) ? { filing: filing.value, raw: raw.subarray(end) } : none
  })

/** RFC 2047 encoded words in UTF-8, which is what Takeout writes. A run is decoded as one piece. */
const decodeWords = (value: string) =>
  value.replace(/(\?=)\s+(?==\?)/g, "$1").replace(/(?:=\?utf-8\?[bq]\?[^?]*\?=)+/gi, (run) => {
    try {
      const binary = [...run.matchAll(/=\?utf-8\?([bq])\?([^?]*)\?=/gi)]
        .map(([, how, text = ""]) =>
          how?.toLowerCase() === "b"
            ? atob(text)
            : text
                .replace(/_/g, " ")
                .replace(/=([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16))),
        )
        .join("")
      return dec.decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)))
    } catch {
      return run
    }
  })

/** The first `X-Gmail-Labels` header, decoded; null without one. Takeout writes it above the original's. */
export const gmailLabels = (raw: Uint8Array) => {
  const head = dec.decode(raw.subarray(0, 16 * 1024)).split(/\r?\n\r?\n/)[0] ?? ""
  const found = /^X-Gmail-Labels:((?:.*\r?\n[ \t])*.*)/im.exec(head)?.[1]
  return found === undefined ? null : decodeWords(found.replace(/\r?\n[ \t]/g, " ").trim())
}

/** Gmail's own labels (Google Takeout's `X-Gmail-Labels`), and where they put a message. */
const GMAIL_SYSTEM = new Set([
  "inbox",
  "sent",
  "trash",
  "spam",
  "drafts",
  "archived",
  "opened",
  "unread",
  "starred",
  "important",
  "chat",
  "scheduled",
  "snoozed",
])

/**
 * Where Google Takeout says a message was. Takeout writes one mbox for the whole account, with each
 * message's labels in a header; `value` is that header, decoded. Names are as in an English account:
 * in another language the folders arrive as labels.
 */
export const gmailFiling = (value: string) => {
  const names = [...value.matchAll(/"((?:[^"]|"")*)"|([^,]+)/g)]
    .map((m) => (m[1]?.replace(/""/g, '"') ?? m[2] ?? "").trim())
    .filter(Boolean)
  const has = (name: string) => names.some((n) => n.toLowerCase() === name)
  const folder = has("trash")
    ? ("trash" as const)
    : has("spam")
      ? ("spam" as const)
      : has("inbox")
        ? ("inbox" as const)
        : has("sent")
          ? ("sent" as const)
          : ("archive" as const)
  return {
    folder,
    draft: has("drafts"),
    seen: !has("unread"),
    starred: has("starred"),
    labels: names.filter((n) => !GMAIL_SYSTEM.has(n.toLowerCase()) && !/^category[ _]/i.test(n)),
  }
}
