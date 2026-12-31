import { and, count, eq, gte, isNull, lt } from "drizzle-orm"
import * as Effect from "effect/Effect"
import { alerts, inboundMessages } from "../db/schema.ts"
import { Database } from "../services/Database.ts"
import { clearAlert, raiseAlert } from "./alerts.ts"

const KEY = "inbound_undelivered"
const MINUTE = 60_000
/** A first failure usually files itself on the next try; past this it's worth a person's attention. */
const FAILING_FOR = 30 * MINUTE
/** Older held mail stays in the list (Settings, Undelivered mail) but no longer keeps the alert open. */
const HELD_FOR = 30 * 24 * 60 * MINUTE

const messages = (n: number) => `${n} ${n === 1 ? "message" : "messages"}`

/**
 * `inbound_undelivered`: mail Mailyard accepted but hasn't finished with: it is in no mailbox, or it is
 * filed and a forward or another step after it keeps failing. The sender thinks it arrived, so someone
 * has to know. Critical while messages keep failing (it goes to the owner by email), a warning
 * when they are only held.
 *
 * Failing mail raises it every hour. Held mail raises it when it's held (`held: true`), so resolving the
 * alert by hand is enough to dismiss it. It clears once nothing is left. Never fails its caller.
 */
export const syncInboundAlert = (input: { readonly held?: boolean; readonly now?: number }) =>
  Effect.gen(function* () {
    const database = yield* Database
    const now = input.now ?? Date.now()
    const tally = (operation: string, status: "failed" | "held", when: ReturnType<typeof lt>) =>
      database
        .query(operation, (db) =>
          db
            .select({ n: count() })
            .from(inboundMessages)
            .where(and(eq(inboundMessages.status, status), when))
            .get(),
        )
        .pipe(Effect.map((r) => r?.n ?? 0))
    const failing = yield* tally(
      "inbound.failing",
      "failed",
      lt(inboundMessages.receivedAt, now - FAILING_FOR),
    )
    const held = yield* tally("inbound.held", "held", gte(inboundMessages.receivedAt, now - HELD_FOR))
    if (failing + held === 0) return yield* clearAlert(KEY, "inbound")
    if (failing === 0 && !input.held) {
      const open = yield* database.query("inbound.alertOpen", (db) =>
        db
          .select({ id: alerts.id })
          .from(alerts)
          .where(and(eq(alerts.key, KEY), isNull(alerts.resolvedAt)))
          .get(),
      )
      if (!open) return
    }
    yield* raiseAlert({
      key: KEY,
      kind: "inbound_undelivered",
      severity: failing > 0 ? "critical" : "warning",
      title: `${messages(failing + held)} received but not fully delivered`,
      detail: [
        failing > 0
          ? `${messages(failing)} could not be filed, or forwarded, yet; Mailyard keeps trying.`
          : null,
        held > 0 ? `${messages(held)} held: unreadable, or for an address that no longer exists.` : null,
        "Every one is stored. Open the list to see why and try again.",
      ]
        .filter(Boolean)
        .join(" "),
      subject: { type: "inbound", id: "undelivered" },
      count: failing + held,
    })
  }).pipe(Effect.catchCause((cause) => Effect.logError("inbound: could not update its alert", cause)))
