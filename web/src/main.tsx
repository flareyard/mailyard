import "./styles/mailyard.css"
import "./styles/mail.css"
import "./styles/audience.css"
import "./styles/ops.css"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createRouter, RouterProvider } from "@tanstack/react-router"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { ApiError } from "./api/client.ts"
import { parseSearch, stringifySearch } from "./audience/kit/search.ts"
import { onNotificationOpen } from "./notifications/browser.ts"
import { routeTree } from "./routeTree.gen.ts"
import { RouteError } from "./ui/RouteError.tsx"

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      refetchOnWindowFocus: true,
      // Refusals are answers, not outages: don't retry a 4xx.
      retry: (n, e) => !(e instanceof ApiError && e.status >= 400 && e.status < 500) && n < 2,
    },
  },
})

const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: "intent",
  defaultErrorComponent: RouteError,
  scrollRestoration: true,
  // Lists as repeated keys, like the API takes them (`field=…&field=…`); see audience/kit/search.ts.
  parseSearch,
  stringifySearch,
})

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router
  }
  interface StaticDataRouteOption {
    title?: string
  }
}

onNotificationOpen((path) => router.navigate({ href: path }))

const root = document.getElementById("root")
if (!root) throw new Error("index.html has no #root")
createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
)
