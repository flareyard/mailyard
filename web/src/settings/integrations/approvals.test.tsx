// @vitest-environment jsdom
/**
 * A held send is approved as it was read: the whole email is on screen first, the yes names that version, and
 * a refusal because it changed brings up the new one.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#x">{children}</a>,
  getRouteApi: () => ({}),
}))

const { state } = vi.hoisted(() => {
  const state = {
    draft: {} as Record<string, unknown>,
    asked: {} as Record<string, unknown>,
    hold: null as Promise<void> | null,
    approve: (): Response => Response.json({}),
    sent: [] as unknown[],
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init)
    const path = new URL(req.url).pathname
    if (path.endsWith("/approve")) {
      state.sent.push(await req.json())
      return state.approve()
    }
    if (state.hold) await state.hold
    if (path.includes("/drafts/")) return Response.json(state.draft)
    return Response.json({ asked: state.asked })
  }) as typeof fetch
  return { state }
})

import { ApprovalCard } from "./Approvals.tsx"
import type { Approval } from "./queries.ts"

const LONG = `${"A line of the reply.\n".repeat(60)}The last line.`
const held = (over: Partial<Approval>): Approval => ({
  id: "apv_1",
  keyId: "key_1",
  kind: "draft",
  mailboxId: "mbx_1",
  draftId: "drf_1",
  recipients: ["ada@x.com"],
  subject: "As asked",
  from: "hermes@x.com",
  status: "pending",
  createdAt: 1,
  decidedAt: null,
  decidedBy: null,
  reason: null,
  result: null,
  draftVersion: 10,
  ...over,
})
const direct = held({ kind: "transactional", mailboxId: null, draftId: null, draftVersion: null })

beforeEach(() => {
  state.sent = []
  state.hold = null
  state.approve = () => Response.json(held({ status: "approved" }))
  state.draft = {
    from: "hermes@x.com",
    to: [{ name: "Ada", address: "ada@x.com" }],
    cc: [{ address: "cc@x.com" }],
    bcc: [{ address: "hidden@x.com" }],
    subject: "As it is now",
    bodyText: LONG,
    bodyHtml: null,
    attachments: [{ filename: "a.pdf", mimeType: "application/pdf", size: 2048 }],
    updatedAt: 10,
  }
  state.asked = {
    preview: { to: "ada@x.com", subject: "Filled in", html: "<p>Hi Ada</p>", text: "Hi Ada" },
    fingerprint: "f1",
    problem: null,
    headers: null,
    body: null,
    template: { id: "t", name: "welcome", version: 3 },
    data: null,
    replyTo: null,
    attachments: [],
  }
})
afterEach(() => cleanup())

const mount = (a: Approval) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ApprovalCard a={a} asker={{ name: "Hermes" }} admin onReject={() => {}} />
    </QueryClientProvider>,
  )
const approveButton = () => screen.getByRole("button", { name: "Approve" })

describe("approving a held send", () => {
  it("shows the whole draft, with every recipient and attachment, and approves that version", async () => {
    mount(held({}))
    expect(await screen.findByText(/The last line\./)).toBeTruthy()
    for (const text of ["Ada <ada@x.com>", "cc@x.com", "hidden@x.com", "As it is now", "a.pdf"])
      expect(screen.getByText(text)).toBeTruthy()
    fireEvent.click(approveButton())
    await waitFor(() => expect(state.sent).toEqual([{ draftVersion: 10 }]))
  })

  it("can't be approved before the email is on screen", async () => {
    let load = () => {}
    state.hold = new Promise((r) => {
      load = r
    })
    mount(held({}))
    fireEvent.click(approveButton())
    expect(approveButton().getAttribute("aria-disabled")).toBe("true")
    load()
    await screen.findByText(/The last line\./)
    expect(state.sent).toEqual([])
  })

  it("says when the draft was edited after the agent asked", async () => {
    state.draft.updatedAt = 11
    mount(held({}))
    expect(await screen.findByText(/Edited since Hermes asked/)).toBeTruthy()
  })

  it("shows the new version when it changed after it was read", async () => {
    mount(held({}))
    await screen.findByText(/The last line\./)
    state.approve = () => {
      state.draft = { ...state.draft, bodyText: "Rewritten", updatedAt: 12 }
      return Response.json({ _tag: "Conflict", reason: "changed", message: "Changed." }, { status: 409 })
    }
    fireEvent.click(approveButton())
    expect(await screen.findByText("Rewritten")).toBeTruthy()
    expect(screen.getByRole("alert").textContent).toContain("changed after you read it")
    state.approve = () => Response.json(held({ status: "approved" }))
    fireEvent.click(approveButton())
    await waitFor(() => expect(state.sent).toEqual([{ draftVersion: 10 }, { draftVersion: 12 }]))
  })

  it("shows a direct send as rendered, in a sandboxed frame, and approves that rendering", async () => {
    mount(direct)
    const frame = (await screen.findByTitle("Email: Filled in")) as HTMLIFrameElement
    expect(frame.getAttribute("sandbox")).toBe("")
    expect(frame.getAttribute("srcdoc")).toContain("Hi Ada")
    expect(screen.getByText("welcome")).toBeTruthy()
    fireEvent.click(approveButton())
    await waitFor(() => expect(state.sent).toEqual([{ fingerprint: "f1" }]))
  })

  it("says why a direct send can't go, and doesn't offer to approve it", async () => {
    state.asked = { ...state.asked, preview: null, fingerprint: null, problem: "Template welcome: archived." }
    mount(direct)
    expect(await screen.findByText(/Template welcome: archived/)).toBeTruthy()
    expect(approveButton().getAttribute("aria-disabled")).toBe("true")
  })
})
