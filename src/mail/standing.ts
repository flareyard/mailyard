import { eq } from "drizzle-orm"
import * as Effect from "effect/Effect"
import { apiKeys, members, sessions } from "../db/schema.ts"
import { type Caller, isRevoked, ROOT, type Scope } from "../domain/apiKeys.ts"
import { callerFor } from "../domain/people.ts"
import { Database } from "../services/Database.ts"
import { requireMailbox } from "./access.ts"

/** Who opened something that outlives its request (a live socket, a long-poll), without their secret. */
export interface Standing {
  readonly keyId: string
  readonly member: boolean
  readonly sessionId: string | null
}

export const standingOf = (caller: Caller): Standing => ({
  keyId: caller.keyId,
  member: caller.member !== undefined,
  sessionId: caller.sessionId ?? null,
})

/** The caller as they are now: their key, their role, their session. Null once any of them has ended. */
const callerNow = Effect.fn("mail.callerNow")(function* (who: Standing, now: number) {
  const database = yield* Database
  if (who.sessionId !== null) {
    const id = who.sessionId
    const session = yield* database.query("standing.session", (db) =>
      db
        .select({ endedAt: sessions.endedAt, expiresAt: sessions.expiresAt })
        .from(sessions)
        .where(eq(sessions.id, id))
        .get(),
    )
    if (!session || session.endedAt !== null || now >= session.expiresAt) return null
  }
  if (who.member) {
    const member = yield* database.query("standing.member", (db) =>
      db.select().from(members).where(eq(members.id, who.keyId)).get(),
    )
    return member && member.removedAt === null ? callerFor(member) : null
  }
  // A new admin key is a new deploy, which drops every socket.
  if (who.keyId === ROOT.keyId) return ROOT
  const key = yield* database.query("standing.key", (db) =>
    db.select().from(apiKeys).where(eq(apiKeys.id, who.keyId)).get(),
  )
  if (!key || isRevoked(key.revokedAt, now)) return null
  return { keyId: key.id, kind: key.kind, scopes: key.scopes as ReadonlyArray<Scope> } satisfies Caller
})

/**
 * Whether someone who was let into a mailbox may still read it: not signed out, revoked, removed, or
 * taken off the mailbox since. Fails only when the database can't say.
 */
export const stillReads = Effect.fn("mail.stillReads")(function* (
  who: Standing,
  mailboxId: string,
  now = Date.now(),
) {
  const caller = yield* callerNow(who, now)
  if (!caller) return false
  return yield* requireMailbox(caller, mailboxId, "read").pipe(
    Effect.as(true),
    Effect.catchTags({
      MailboxAccessDenied: () => Effect.succeed(false),
      MailboxMissing: () => Effect.succeed(false),
    }),
  )
})
