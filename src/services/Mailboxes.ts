import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { Bindings } from "../Bindings.ts"
import type { FilingOptions, InboundDelivery } from "../mailbox/types.ts"

export class MailboxUnavailable extends Schema.TaggedError<MailboxUnavailable>()("MailboxUnavailable", {
  mailboxId: Schema.String,
  cause: Schema.Defect(),
}) {}

/** Files messages into a mailbox. A MailboxDO per mailbox on Cloudflare. */
export class Mailboxes extends Context.Service<
  Mailboxes,
  {
    deliver(
      mailboxId: string,
      delivery: InboundDelivery,
      filing?: FilingOptions,
    ): Effect.Effect<
      { readonly id: string; readonly stored: boolean; readonly threadId: string },
      MailboxUnavailable
    >
    /** How many messages the mailbox holds. */
    count(mailboxId: string): Effect.Effect<number, MailboxUnavailable>
    /** The messages it holds and the bytes they take in R2. */
    storage(
      mailboxId: string,
    ): Effect.Effect<{ readonly messages: number; readonly bytes: number }, MailboxUnavailable>
    /** Deletes everything the mailbox stores. Only after an export (src/domain/mailboxes.ts). */
    erase(mailboxId: string): Effect.Effect<void, MailboxUnavailable>
    /** Erases it unless it holds mail stored after `through`; says whether it did. */
    eraseStoredBy(mailboxId: string, through: number): Effect.Effect<boolean, MailboxUnavailable>
    /** Gives a sent copy the Message-ID Email Service assigned it. */
    setMessageId(mailboxId: string, id: string, messageId: string): Effect.Effect<void, MailboxUnavailable>
  }
>()("mailyard/Mailboxes") {
  static readonly layer = Layer.effect(
    Mailboxes,
    Effect.gen(function* () {
      const { MAILBOX } = yield* Bindings
      return Mailboxes.of({
        deliver: (mailboxId, delivery, filing) =>
          Effect.tryPromise({
            try: async () => {
              const result = await MAILBOX.get(MAILBOX.idFromName(mailboxId)).deliver(delivery, filing)
              return { id: result.id, stored: result.stored, threadId: result.threadId }
            },
            catch: (cause) => new MailboxUnavailable({ mailboxId, cause }),
          }),
        count: (mailboxId) =>
          Effect.tryPromise({
            try: () => MAILBOX.get(MAILBOX.idFromName(mailboxId)).count(),
            catch: (cause) => new MailboxUnavailable({ mailboxId, cause }),
          }),
        storage: (mailboxId) =>
          Effect.tryPromise({
            try: async () => {
              const s = await MAILBOX.get(MAILBOX.idFromName(mailboxId)).storage()
              return { messages: s.messages, bytes: s.bytes }
            },
            catch: (cause) => new MailboxUnavailable({ mailboxId, cause }),
          }),
        setMessageId: (mailboxId, id, messageId) =>
          Effect.tryPromise({
            try: async () => {
              await MAILBOX.get(MAILBOX.idFromName(mailboxId)).setMessageId(id, messageId)
            },
            catch: (cause) => new MailboxUnavailable({ mailboxId, cause }),
          }),
        eraseStoredBy: (mailboxId, through) =>
          Effect.tryPromise({
            try: () => MAILBOX.get(MAILBOX.idFromName(mailboxId)).eraseStoredBy(through),
            catch: (cause) => new MailboxUnavailable({ mailboxId, cause }),
          }),
        erase: (mailboxId) =>
          Effect.tryPromise({
            try: () => MAILBOX.get(MAILBOX.idFromName(mailboxId)).erase(),
            catch: (cause) => new MailboxUnavailable({ mailboxId, cause }),
          }),
      })
    }),
  )
}
