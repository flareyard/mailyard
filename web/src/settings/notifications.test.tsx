// @vitest-environment jsdom
/** Choices save by themselves, whole and in the order they were made. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, expect, it, vi } from "vitest"

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#x">{children}</a>,
}))
let stored: Record<string, unknown> = { mailboxes: [], alerts: true, hideContent: false }
let refuse = false
let answering = 0
let overlapped = false
vi.stubGlobal(
  "fetch",
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init)
    const path = new URL(req.url).pathname
    if (path === "/v1/mailboxes")
      return Response.json({
        mailboxes: [{ id: "mbx_1", address: "support@x.dev", displayName: "Support", holdsMail: true }],
      })
    if (path === "/v1/push/subscriptions") return Response.json({ subscriptions: [] })
    if (path === "/v1/push/preferences") {
      if (req.method === "GET") return Response.json(stored)
      const next = await req.json()
      overlapped ||= answering > 0
      answering++
      await new Promise((r) => setTimeout(r, 10))
      answering--
      if (refuse) return Response.json({ _tag: "InternalError", message: "down" }, { status: 500 })
      stored = next
      return Response.json(next)
    }
    return Response.json({ role: "sender", scopes: [], via: "session-member", user: null, key: null })
  }),
)
const { NotificationsPage } = await import("./Notifications.tsx")
afterEach(() => cleanup())
const mount = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <NotificationsPage />
    </QueryClientProvider>,
  )
const choice = async (name: string) =>
  within(await screen.findByRole("group", { name: "Notifications for support@x.dev" })).getByRole("button", {
    name,
  })

it("saves a mailbox's choice and a switch without losing either", async () => {
  mount()
  fireEvent.click(await choice("Assigned to me"))
  await waitFor(async () =>
    expect((await choice("Assigned to me")).getAttribute("aria-pressed")).toBe("true"),
  )
  fireEvent.click(screen.getByRole("checkbox", { name: "Hide who and what" }))
  await waitFor(() =>
    expect(stored).toEqual({
      mailboxes: [{ mailboxId: "mbx_1", notify: "assigned" }],
      alerts: true,
      hideContent: true,
    }),
  )
  expect(overlapped).toBe(false)
  // Alerts go to people who manage the workspace, so a sender isn't offered them.
  expect(screen.queryByRole("checkbox", { name: "Alerts" })).toBeNull()
})

it("puts the choice back when it isn't saved", async () => {
  stored = { mailboxes: [], alerts: true, hideContent: false }
  refuse = true
  mount()
  fireEvent.click(await choice("Off"))
  await waitFor(async () => expect((await choice("Off")).getAttribute("aria-pressed")).toBe("true"))
  await waitFor(async () => expect((await choice("All")).getAttribute("aria-pressed")).toBe("true"))
})
