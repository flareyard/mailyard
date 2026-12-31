/**
 * Pure logic for Settings → Undelivered mail (GET /v1/inbound): the view in the URL, and what a message's
 * status and stored error mean in words. Tested in inbound.test.tsx.
 */
import type { paths } from "../../api/schema.d.ts"

export type Inbound =
  paths["/v1/inbound"]["get"]["responses"]["200"]["content"]["application/json"]["messages"][number]

export const VIEWS = [
  { value: "undelivered", label: "Undelivered" },
  { value: "rejected", label: "Refused" },
  { value: "all", label: "Everything" },
] as const
export type View = (typeof VIEWS)[number]["value"]

export type InboundSearch = { view?: Exclude<View, "undelivered">; cursor?: string; fx?: string }

export function validateInbound(s: Record<string, unknown>): InboundSearch {
  const out: InboundSearch = {}
  if (s.view === "rejected" || s.view === "all") out.view = s.view
  if (typeof s.cursor === "string" && s.cursor) out.cursor = s.cursor
  if (typeof s.fx === "string" && s.fx) out.fx = s.fx
  return out
}

/** The API's query for a view. */
export function apiQuery(s: InboundSearch) {
  const view = s.view ?? "undelivered"
  return {
    limit: "50",
    ...(view === "all" ? {} : { status: view as Exclude<View, "all"> }),
    ...(s.cursor ? { cursor: s.cursor } : {}),
  }
}

const STATUS: Record<Inbound["status"], { label: string; pill: string }> = {
  received: { label: "Being filed", pill: "pill-info" },
  filed: { label: "Delivered", pill: "pill-pass" },
  rejected: { label: "Refused", pill: "pill-neutral" },
  held: { label: "Held", pill: "pill-warn" },
  failed: { label: "Retrying", pill: "pill-fail" },
  consumed: { label: "Handled by Mailyard", pill: "pill-neutral" },
}
export const statusOf = (m: Pick<Inbound, "status">) => STATUS[m.status]

/** Why a message is where it is, for a person. The stored error stays beside it for a bug report. */
export function reasonOf(m: Pick<Inbound, "status" | "error">): string {
  const error = m.error ?? ""
  if (m.status === "rejected") return `${error || "Refused"}. The sender was told it wasn’t delivered.`
  if (m.status === "failed")
    return "Something broke while filing it. Mailyard tries again by itself for about 14 hours, then every so often."
  if (m.status === "held") {
    if (error.startsWith("ParseFailed"))
      return "Mailyard couldn’t read this message. The original is kept as it arrived."
    if (error.startsWith("RawMissing")) return "Its stored copy is gone, so it can’t be filed."
    return `${error || "No mailbox takes it"}. Create the address, then try again.`
  }
  if (m.status === "received") return "It just arrived."
  if (m.status === "consumed") return "An unsubscribe request, a DMARC report or a test message."
  return "In its mailbox."
}

export const canRetry = (m: Pick<Inbound, "status">) =>
  m.status === "failed" || m.status === "held" || m.status === "rejected"
