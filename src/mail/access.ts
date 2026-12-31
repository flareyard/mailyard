import { and, eq, isNull, notInArray, or, type SQL, sql } from "drizzle-orm"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
  inboundDeliveries,
  inboundMessages,
  mailboxes,
  mailboxMembers,
  mailboxPeople,
  members,
  messagesOut,
} from "../db/schema.ts"
import type { Caller, Scope } from "../domain/apiKeys.ts"
import { HOLDS_MAIL } from "../domain/mailboxes.ts"
import { can, isManager, SEES_ALL_MAILBOXES } from "../domain/permissions.ts"
import { Database } from "../services/Database.ts"

export class MailboxAccessDenied extends Schema.TaggedError<MailboxAccessDenied>()("MailboxAccessDenied", {
  message: Schema.String,
  /** `mailbox_role`: a person with viewer access tried to change or send (M9.2), with who owns it. */
  reason: Schema.optionalKey(Schema.Literals(["mailbox_role", "role"])),
  role: Schema.optionalKey(Schema.String),
  owners: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}
export class MailboxMissing extends Schema.TaggedError<MailboxMissing>()("MailboxMissing", {
  id: Schema.String,
}) {}

export type Access = "read" | "write" | "send"
export type MailboxRole = "owner" | "member" | "viewer"

/** Whether a caller sees every mailbox: root, admin keys, owners and admins, senders and viewers. */
export const seesAllMailboxes = (caller: Caller) =>
  caller.member ? SEES_ALL_MAILBOXES.has(caller.member.role) : caller.keyId === "root" || isManager(caller)

/** The caller's access in one mailbox: a key's membership, or a person's (HAL-3361). */
export const membershipIn = Effect.fn("mail.membershipIn")(function* (caller: Caller, mailboxId: string) {
  const database = yield* Database
  const row = caller.member
    ? yield* database.query("mail.personMembership", (db) =>
        db
          .select({ role: mailboxPeople.role })
          .from(mailboxPeople)
          .where(and(eq(mailboxPeople.mailboxId, mailboxId), eq(mailboxPeople.memberId, caller.keyId)))
          .get(),
      )
    : yield* database.query("mail.membership", (db) =>
        db
          .select({ role: mailboxMembers.role })
          .from(mailboxMembers)
          .where(and(eq(mailboxMembers.mailboxId, mailboxId), eq(mailboxMembers.apiKeyId, caller.keyId)))
          .get(),
      )
  return (row?.role ?? null) as MailboxRole | null
})

/** Every mailbox the caller has been given, with the access in each. */
export const membershipsOf = Effect.fn("mail.membershipsOf")(function* (caller: Caller) {
  const database = yield* Database
  const rows = caller.member
    ? yield* database.query("mail.personMemberships", (db) =>
        db
          .select({ mailboxId: mailboxPeople.mailboxId, role: mailboxPeople.role })
          .from(mailboxPeople)
          .where(eq(mailboxPeople.memberId, caller.keyId))
          .all(),
      )
    : yield* database.query("mail.memberships", (db) =>
        db
          .select({ mailboxId: mailboxMembers.mailboxId, role: mailboxMembers.role })
          .from(mailboxMembers)
          .where(eq(mailboxMembers.apiKeyId, caller.keyId))
          .all(),
      )
  return new Map(rows.map((r) => [r.mailboxId, r.role as MailboxRole]))
})

/** The ids of the mailboxes a caller was given, as a subquery: it binds one parameter however many there are. */
const givenMailboxes = (caller: Caller): SQL =>
  caller.member
    ? sql`(select ${mailboxPeople.mailboxId} from ${mailboxPeople} where ${mailboxPeople.memberId} = ${caller.keyId})`
    : sql`(select ${mailboxMembers.mailboxId} from ${mailboxMembers} where ${mailboxMembers.apiKeyId} = ${caller.keyId})`

/**
 * Which `messages_out` rows a caller may read, as a condition; undefined when it's all of them. The
 * workspace's own sends (API, campaigns, automations) need no mailbox; mail sent from a mailbox needs
 * that mailbox, as opening it there does.
 */
export const readableSent = (caller: Caller): SQL | undefined =>
  seesAllMailboxes(caller)
    ? undefined
    : or(
        and(isNull(messagesOut.mailboxId), notInArray(messagesOut.stream, ["mailbox", "reply"])),
        sql`${messagesOut.mailboxId} in ${givenMailboxes(caller)}`,
      )

/**
 * Which `inbound_messages` rows a caller may read, as a condition; undefined when it's all of them. A
 * row that resolved to no mailbox (bounced, held) is the workspace's, for callers who see every mailbox.
 */
export const readableInbound = (caller: Caller): SQL | undefined =>
  seesAllMailboxes(caller)
    ? undefined
    : sql`(exists (select 1 from json_each(${inboundMessages.resolution}, '$.mailboxIds') where value in ${givenMailboxes(caller)})
        or exists (select 1 from ${inboundDeliveries} where ${inboundDeliveries.inboundId} = ${inboundMessages.id} and ${inboundDeliveries.mailboxId} in ${givenMailboxes(caller)}))`

/** The people who own a mailbox, for a viewer's refusal ("ask Ada or Grace"). */
const ownersOf = Effect.fn("mail.owners")(function* (mailboxId: string) {
  const database = yield* Database
  const rows = yield* database.query("mail.owners", (db) =>
    db
      .select({ name: members.name })
      .from(mailboxPeople)
      .innerJoin(members, eq(members.id, mailboxPeople.memberId))
      .where(and(eq(mailboxPeople.mailboxId, mailboxId), eq(mailboxPeople.role, "owner")))
      .limit(10)
      .all(),
  )
  return rows.map((r) => r.name)
})

/**
 * Who may do what in a mailbox.
 * - Keys: root and admin keys may do everything. Otherwise the key needs the matching scope (`read`,
 *   or `send` to send) and a membership: viewers read; owners and members also change and send.
 * - People (HAL-3361): owners and admins may do everything. Senders and viewers read every mailbox;
 *   agents read only the ones they're given. Changing or sending needs `mail.send` from the role and
 *   owner or member access in the mailbox.
 */
export const requireMailbox = Effect.fn("mail.requireMailbox")(function* (
  caller: Caller,
  mailboxId: string,
  need: Access,
) {
  const database = yield* Database
  const mailbox = yield* database.query("mail.mailbox", (db) =>
    db.select().from(mailboxes).where(eq(mailboxes.id, mailboxId)).get(),
  )
  if (!mailbox || !HOLDS_MAIL.has(mailbox.kind)) return yield* new MailboxMissing({ id: mailboxId })
  if (caller.keyId === "root" || isManager(caller)) return { mailbox, role: "admin" as const }
  if (caller.member) {
    const membership = yield* membershipIn(caller, mailboxId)
    if (need === "read") {
      if (membership || SEES_ALL_MAILBOXES.has(caller.member.role))
        return { mailbox, role: membership ?? ("viewer" as const) }
      return yield* new MailboxAccessDenied({ message: "You haven't been given this mailbox." })
    }
    if (!can(caller, "mail.send"))
      return yield* new MailboxAccessDenied({
        message: `Your role (${caller.member.role}) can read mail but not change or send it.`,
        reason: "role",
        role: caller.member.role,
      })
    if (!membership)
      return yield* new MailboxAccessDenied({
        message: "You can read this mailbox but haven't been given it to reply or send from.",
      })
    if (membership === "viewer")
      return yield* new MailboxAccessDenied({
        message: "You're a viewer in this mailbox: you can read it but not change it or send from it.",
        reason: "mailbox_role",
        role: "viewer",
        owners: yield* ownersOf(mailboxId),
      })
    return { mailbox, role: membership }
  }
  const scope: Scope = need === "send" ? "send" : "read"
  if (!caller.scopes.includes(scope)) {
    return yield* new MailboxAccessDenied({ message: `This key lacks the "${scope}" scope.` })
  }
  const membership = yield* membershipIn(caller, mailboxId)
  if (!membership)
    return yield* new MailboxAccessDenied({ message: "This key isn't a member of this mailbox." })
  if (need !== "read" && membership === "viewer") {
    return yield* new MailboxAccessDenied({
      message: "Viewers can read this mailbox but not change it or send from it.",
    })
  }
  return { mailbox, role: membership }
})
