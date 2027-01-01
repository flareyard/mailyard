// @vitest-environment jsdom
/** The live socket usually answers before `GET …/folders`: its counts must not pass for the whole answer. */
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useMailboxLive } from "./useMailboxLive.ts"

class FakeSocket {
  static last: FakeSocket | null = null
  static OPEN = 1
  readyState = 1
  onmessage?: (e: { data: string }) => void
  constructor() {
    FakeSocket.last = this
  }
  send() {}
  close() {}
}

const count = (unreadThreads: number) => [{ folder: "inbox", threads: 9, unreadThreads }]
const body = { folders: count(1), labels: [{ id: "l1" }], smartFolders: [{ id: "s1" }], views: [] }
type Body = typeof body

let answer: { resolve: (b: Body) => void; reject: (e: Error) => void }
const key = ["mailboxes", "mbx_1", "folders"]

function Probe() {
  useMailboxLive("mbx_1")
  const q = useQuery<Body>({
    queryKey: key,
    queryFn: () =>
      new Promise((resolve, reject) => {
        answer = { resolve, reject }
      }),
    retry: false,
  })
  // As FolderPane reads it.
  const shown = q.data
    ? `${q.data.smartFolders.length} smart, ${q.data.folders[0]?.unreadThreads} unread`
    : q.isError
      ? "error"
      : "loading"
  return <p data-testid="out">{shown}</p>
}

const out = () => screen.getByTestId("out").textContent
const frame = (unread: number, type = "hello") =>
  act(async () => FakeSocket.last?.onmessage?.({ data: JSON.stringify({ type, counts: count(unread) }) }))

let qc: QueryClient
beforeEach(() => {
  vi.stubGlobal("WebSocket", FakeSocket)
  qc = new QueryClient()
  render(
    <QueryClientProvider client={qc}>
      <Probe />
    </QueryClientProvider>,
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it("keeps loading when counts arrive before the folders, then shows both", async () => {
  await frame(4)
  expect(out()).toBe("loading")
  await frame(5, "threads.changed")
  expect(qc.getQueryData(key)).toBeUndefined()
  await act(async () => answer.resolve(body))
  await waitFor(() => expect(out()).toBe("1 smart, 5 unread"))
  expect(qc.getQueryData<Body>(key)?.labels).toEqual(body.labels)
})

it("applies counts straight away once the folders are there", async () => {
  await act(async () => answer.resolve(body))
  await waitFor(() => expect(out()).toBe("1 smart, 1 unread"))
  await frame(7)
  await waitFor(() => expect(out()).toBe("1 smart, 7 unread"))
})

it("shows the folders' own error, not half an answer, when they fail after a frame", async () => {
  await frame(4)
  await act(async () => answer.reject(new Error("down")))
  await waitFor(() => expect(out()).toBe("error"))
  expect(qc.getQueryData(key)).toBeUndefined()
})

it("moves the scheduled count with the drafts, when a frame carries it", async () => {
  await act(async () => answer.resolve({ ...body, views: { scheduled: 1, starred: 2 } } as unknown as Body))
  await waitFor(() => expect(out()).toBe("1 smart, 1 unread"))
  await act(async () =>
    FakeSocket.last?.onmessage?.({
      data: JSON.stringify({ type: "drafts.changed", counts: count(1), scheduled: 0 }),
    }),
  )
  expect(qc.getQueryData<{ views: unknown }>(key)?.views).toEqual({ scheduled: 0, starred: 2 })
})
