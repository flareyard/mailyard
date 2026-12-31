/**
 * What a route shows when it throws, in place of the router's bare default. Inside the app it fills the
 * page area, so the sidebar still works. Try again drops the answers
 * the page was drawn from, and draws it again.
 */
import { useQueryClient, useQueryErrorResetBoundary } from "@tanstack/react-query"
import { Link, useRouter } from "@tanstack/react-router"
import { useContext, useEffect, useState } from "react"
import { ApiError } from "../api/client.ts"
import { PageTitleContext } from "../shell/title.tsx"
import { Icon } from "./icons.tsx"
import { RequestId } from "./Panel.tsx"

type Props = { error: unknown; reset: () => void }

/** A screen's code that's no longer on the server: Mailyard was updated while this tab was open. */
const STALE_BUILD = /dynamically imported module|importing a module script failed/i
const RETRY_WAIT_MS = 5000
const OFFLINE = /failed to fetch|networkerror|load failed/i

export function describeRouteError(error: unknown) {
  if (error instanceof ApiError)
    return {
      stale: false,
      title: "This page didn’t open",
      why: `The API answered ${error.status}: ${error.message}`,
    }
  const message = error instanceof Error ? error.message : ""
  if (STALE_BUILD.test(message))
    return {
      stale: true,
      title: "This page needs a reload",
      why: "Mailyard was probably updated while this tab was open, so this page’s code has moved.",
    }
  if (OFFLINE.test(message))
    return {
      stale: false,
      title: "This page didn’t open",
      why: "Mailyard couldn’t be reached. Check your connection, then try again.",
    }
  return {
    stale: false,
    title: "This page didn’t open",
    why: "Something in the page broke while it was being drawn. Your mail and settings aren’t affected.",
  }
}

export function RouteError({ error, reset }: Props) {
  const router = useRouter()
  const qc = useQueryClient()
  const queries = useQueryErrorResetBoundary()
  const framed = useContext(PageTitleContext) !== null
  const { stale, title, why } = describeRouteError(error)
  useEffect(() => {
    console.error("Mailyard: a page failed", error)
  }, [error])
  const [trying, setTrying] = useState(false)
  const retry = async () => {
    if (stale) return window.location.reload()
    queries.reset()
    // A cached answer may be what broke the page, so it's drawn from new ones. Those the frame also reads
    // (the folders) are fetched before drawing; offline that never settles, hence the limit.
    setTrying(true)
    qc.removeQueries({ type: "inactive" })
    await Promise.race([qc.invalidateQueries(), new Promise((done) => setTimeout(done, RETRY_WAIT_MS))])
    setTrying(false)
    reset()
    void router.invalidate()
  }
  const block = (
    <div className="empty route-error" role="alert">
      <span className="empty-icon">
        <Icon name="warn" />
      </span>
      <h1 className="t-h2">{title}</h1>
      <p>{why}</p>
      <div className="cluster">
        <button
          className="btn btn-primary"
          type="button"
          onClick={retry}
          disabled={trying}
          aria-busy={trying}
        >
          <Icon name="refresh" />
          {stale ? "Reload" : "Try again"}
        </button>
        <Link className="btn btn-secondary" to="/">
          Go to the Overview
        </Link>
      </div>
      {error instanceof ApiError && error.requestId ? <RequestId id={error.requestId} /> : null}
    </div>
  )
  // The app's frame has a <main> already; sign-in, claiming and a frame that broke itself don't.
  return framed ? (
    block
  ) : (
    <main className="route-error-page" id="main">
      {block}
    </main>
  )
}
