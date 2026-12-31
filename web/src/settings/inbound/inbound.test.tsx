// @vitest-environment jsdom
/** Undelivered mail: why each message is there, trying again, and the alert that leads to it. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { subjectRoute } from "../../shell/AlertsDrawer.tsx"
import { apiQuery, reasonOf, validateInbound } from "./logic.ts"

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#inbound">{children}</a>,
  getRouteApi: () => ({ useSearch: () => ({}), useNavigate: () => vi.fn() }),
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const row = {
  id: "inb_1",
  status: "held",
  envelopeFrom: "ann@example.org",
  envelopeTo: "orders@acme.test",
  messageId: null,
  subject: "Where is it?",
  fromAddress: "ann@example.org",
  size: 10,
  sha256: "x",
  via: null,
  tag: null,
  mailboxIds: [],
  deliveredTo: [],
  attempts: 1,
  error: "No mailbox here for orders@acme.test",
  receivedAt: Date.now(),
  filedAt: null,
}

describe("Undelivered mail", () => {
  it("lists what is undelivered, and trying again files it and refreshes the list", async () => {
    let filed = false
    const calls: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init)
        const url = new URL(req.url)
        calls.push(`${req.method} ${url.pathname}${url.search}`)
        if (req.method === "POST") {
          filed = true
          return Response.json({ ...row, status: "filed", error: null })
        }
        return Response.json({ messages: filed ? [] : [row], nextCursor: null })
      }),
    )
    // Imported after the stub: the client keeps the fetch it finds when it loads.
    vi.resetModules()
    const { InboundPage } = await import("./InboundPage.tsx")
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <InboundPage />
      </QueryClientProvider>,
    )
    await screen.findByText("Where is it?")
    expect(calls[0]).toBe("GET /v1/inbound?limit=50&status=undelivered")
    fireEvent.click(screen.getByRole("button", { name: /^Try again/ }))
    await waitFor(() => expect(screen.getByText("All mail reached a mailbox")).toBeTruthy())
    expect(calls).toContain("POST /v1/inbound/inb_1/reprocess")
  })

  it("explains each reason in words", () => {
    expect(reasonOf({ status: "held", error: "ParseFailed: too deep" })).toContain("couldn’t read")
    expect(reasonOf({ status: "held", error: "No mailbox here for a@b.test" })).toBe(
      "No mailbox here for a@b.test. Create the address, then try again.",
    )
    expect(reasonOf({ status: "rejected", error: "No mailbox here for a@b.test" })).toContain(
      "sender was told",
    )
  })

  it("keeps the view in the URL and drops what it doesn't know", () => {
    expect(validateInbound({ view: "rejected", cursor: "1:a", x: 1 })).toEqual({
      view: "rejected",
      cursor: "1:a",
    })
    expect(validateInbound({ view: "nonsense" })).toEqual({})
    expect(apiQuery({ view: "all" })).toEqual({ limit: "50" })
  })

  it("the alert opens it", () => {
    expect(subjectRoute({ type: "inbound", id: "undelivered" })).toBe("/settings/inbound")
  })
})
