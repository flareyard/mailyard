// @vitest-environment jsdom
/** Apps connected with OAuth (HAL-3462): listed as the API has them, and disconnected after a second look. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, expect, it, vi } from "vitest"

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#x">{children}</a>,
}))
const deleted: string[] = []
const grant = {
  id: "grt_1",
  client: { id: "https://claude.ai/x", name: "Claude", host: "claude.ai", registration: "cimd" },
  grantedBy: { id: "mem_1", name: "Ada Lovelace", email: "ada@x.dev" },
  apiKeyId: "key_1",
  scopes: ["read"],
  mailboxIds: ["mbx_1"],
  createdAt: Date.now() - 1000,
  lastUsedAt: null,
}
vi.stubGlobal(
  "fetch",
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init)
    const path = new URL(req.url).pathname
    if (req.method === "DELETE") {
      deleted.push(path)
      return Response.json({ id: "grt_1", revoked: true })
    }
    if (path === "/v1/mailboxes")
      return Response.json({ mailboxes: [{ id: "mbx_1", address: "support@x.dev" }] })
    return Response.json({ oauth: { authorizationServer: null, grants: deleted.length ? [] : [grant] } })
  }),
)
const { DisconnectSheet, OAuthApps } = await import("./OAuthApps.tsx")
afterEach(() => cleanup())

it("shows who approved an app and what it reaches, and disconnects it", async () => {
  const onDisconnect = vi.fn()
  const onClose = vi.fn()
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <OAuthApps onDisconnect={onDisconnect} />
      <DisconnectSheet grantId="grt_1" onClose={onClose} />
    </QueryClientProvider>,
  )
  expect(await screen.findByText("claude.ai")).toBeTruthy()
  expect(screen.getByText(/Approved by Ada Lovelace/)).toBeTruthy()
  expect(await screen.findByText("support@x.dev")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Disconnect Claude" }))
  expect(onDisconnect).toHaveBeenCalledWith("grt_1")
  expect(deleted).toEqual([])
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }))
  await waitFor(() => expect(onClose).toHaveBeenCalled())
  expect(deleted).toEqual(["/v1/integrations/oauth-grants/grt_1"])
  expect(await screen.findByText("No apps connected with OAuth")).toBeTruthy()
})
