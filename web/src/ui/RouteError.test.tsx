// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ApiError } from "../api/client.ts"
import { describeRouteError, RouteError } from "./RouteError.tsx"

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}))
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("a route that throws", () => {
  it("keeps the frame around it, says so, and draws again on Try again", async () => {
    let broken = true
    const root = createRootRoute({
      component: () => (
        <>
          <nav>Sidebar</nav>
          <Outlet />
        </>
      ),
    })
    const page = createRoute({
      getParentRoute: () => root,
      path: "/",
      component: () => {
        if (broken) throw new TypeError("Cannot read properties of undefined (reading 'length')")
        return <p>The inbox</p>
      },
    })
    const router = createRouter({
      routeTree: root.addChildren([page]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
      defaultErrorComponent: RouteError,
    })
    render(
      <QueryClientProvider client={new QueryClient()}>
        {/* biome-ignore lint/suspicious/noExplicitAny: a test router, not the registered one */}
        <RouterProvider router={router as any} />
      </QueryClientProvider>,
    )
    await screen.findByRole("heading", { name: "This page didn’t open" })
    expect(screen.getByText("Sidebar")).toBeTruthy()
    expect(screen.queryByText(/reading 'length'/)).toBeNull()
    broken = false
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await waitFor(() => expect(screen.getByText("The inbox")).toBeTruthy())
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it.each(["only the page reads", "the frame reads too"])(
    "fetches again on Try again, when an answer %s is what broke the page",
    async (who) => {
      let answers = 0
      const read = {
        queryKey: ["page"],
        queryFn: async (): Promise<{ list?: string[] }> => (++answers === 1 ? {} : { list: ["a", "b"] }),
        staleTime: 60_000,
      }
      const root = createRootRoute({
        component: function Frame() {
          useQuery({ ...read, enabled: who === "the frame reads too" })
          return <Outlet />
        },
      })
      const page = createRoute({
        getParentRoute: () => root,
        path: "/",
        component: function Page() {
          const q = useQuery(read)
          if (!q.data) return <p>Loading</p>
          return <p>{(q.data.list as string[]).length} rows</p>
        },
      })
      const router = createRouter({
        routeTree: root.addChildren([page]),
        history: createMemoryHistory({ initialEntries: ["/"] }),
        defaultErrorComponent: RouteError,
      })
      render(
        <QueryClientProvider client={new QueryClient()}>
          {/* biome-ignore lint/suspicious/noExplicitAny: a test router, not the registered one */}
          <RouterProvider router={router as any} />
        </QueryClientProvider>,
      )
      fireEvent.click(await screen.findByRole("button", { name: "Try again" }))
      await waitFor(() => expect(screen.getByText("2 rows")).toBeTruthy())
    },
  )
})

describe("what it says", () => {
  it("names the API's refusal, a lost connection and an updated app apart", () => {
    expect(describeRouteError(new TypeError("Failed to fetch")).why).toContain("couldn’t be reached")
    expect(
      describeRouteError(new TypeError("Failed to fetch dynamically imported module: https://m.test/a.js")),
    ).toMatchObject({ stale: true })
    expect(describeRouteError("odd")).toMatchObject({ stale: false })
    const refused = Object.assign(Object.create(ApiError.prototype), { status: 503, message: "Down" })
    expect(describeRouteError(refused).why).toBe("The API answered 503: Down")
  })
})
