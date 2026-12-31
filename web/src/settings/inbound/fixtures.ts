/**
 * Fixture-mode answers for Settings → Undelivered mail, typed against the generated schema.
 * `?fx=` picks a state: empty · error.
 */
import type { Answer, Json, Override } from "../../fixtures/overrides.ts"
import type { Inbound } from "./logic.ts"

const fx = () =>
  typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("fx")
const ago = (minutes: number) => Date.now() - minutes * 60_000

const message = (over: Partial<Inbound> & Pick<Inbound, "id" | "status">): Inbound => ({
  envelopeFrom: "bounces@mail.example.org",
  envelopeTo: "support@coursified.app",
  messageId: `<${over.id}@example.org>`,
  subject: "Question about my invoice",
  fromAddress: "ann@example.org",
  size: 18_204,
  sha256: "9f2c4a7be1d05386",
  via: null,
  tag: null,
  mailboxIds: [],
  deliveredTo: [],
  attempts: 1,
  error: null,
  receivedAt: ago(30),
  filedAt: null,
  ...over,
})

const messages = (): Inbound[] => [
  message({
    id: "inb_01",
    status: "failed",
    attempts: 6,
    error: "MailboxUnavailable: overloaded",
    receivedAt: ago(74),
  }),
  message({
    id: "inb_02",
    status: "held",
    subject: null,
    fromAddress: null,
    envelopeFrom: "newsletter-bounce-0192837465@very-long-subdomain.mailer.example.com",
    error: "ParseFailed: Maximum MIME nesting depth of 50 levels exceeded",
    receivedAt: ago(320),
  }),
  message({
    id: "inb_03",
    status: "held",
    subject: "Re: Your order",
    envelopeTo: "orders@coursified.app",
    error: "No mailbox here for orders@coursified.app",
    receivedAt: ago(2_900),
  }),
  message({
    id: "inb_04",
    status: "rejected",
    subject: null,
    fromAddress: null,
    envelopeTo: "sales@coursified.app",
    error: "No mailbox here for sales@coursified.app",
    receivedAt: ago(4_100),
  }),
  message({
    id: "inb_05",
    status: "filed",
    mailboxIds: ["mbx_01"],
    deliveredTo: ["mbx_01"],
    filedAt: ago(4_300),
    receivedAt: ago(4_300),
  }),
]

export const INBOUND_OVERRIDES: readonly Override[] = [
  {
    method: "GET",
    path: /^\/v1\/inbound$/,
    answer: (_, __, url): Answer => {
      if (fx() === "error")
        return {
          status: 500,
          body: {
            _tag: "InternalError",
            message: "The list couldn’t be read.",
            requestId: "req_01JAFG2K7M4X",
          },
        }
      const status = url.searchParams.get("status")
      const shown = messages().filter((m) =>
        status === "undelivered"
          ? m.status === "failed" || m.status === "held"
          : !status || m.status === status,
      )
      const body: Json<"/v1/inbound", "get"> = { messages: fx() === "empty" ? [] : shown, nextCursor: null }
      return { status: 200, body }
    },
  },
  {
    method: "POST",
    path: /^\/v1\/inbound\/([^/]+)\/reprocess$/,
    answer: (m): Answer => {
      const found = messages().find((x) => x.id === m[1])
      return found
        ? {
            status: 200,
            body: found.status === "failed" ? { ...found, status: "filed", error: null } : found,
          }
        : { status: 404, body: { _tag: "NotFound", message: "Not found.", requestId: "req_01JAFG2K7M4X" } }
    },
  },
]
