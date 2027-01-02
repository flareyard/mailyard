import { exports } from "cloudflare:workers"

export const ADMIN = "test-admin-key"

export const call = (path: string, init: RequestInit & { key?: string; json?: unknown } = {}) => {
  const headers = new Headers(init.headers)
  if (init.key) headers.set("authorization", `Bearer ${init.key}`)
  if (init.json !== undefined) headers.set("content-type", "application/json")
  return exports.default.fetch(
    new Request(`https://mailyard.test${path}`, {
      ...init,
      headers,
      ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
    }),
  )
}

/**
 * The Origin a browser sends when a form on this page posts to its own site: "null" when the page's
 * Referrer-Policy is no-referrer, the page's origin otherwise (Fetch standard, "append a request
 * Origin header"; measured in Chromium 2027-01-02). Tests of a page's form post with this, not with an
 * Origin they made up, or a page no browser can use still passes.
 */
export const formOrigin = (page: Response, origin = "https://mailyard.test") =>
  page.headers.get("referrer-policy") === "no-referrer" ? "null" : origin

export const json = async <T = Record<string, unknown>>(response: Response) => (await response.json()) as T

export const createKey = async (kind: "secret" | "public", scopes?: Array<string>) => {
  const response = await call("/v1/api-keys", {
    method: "POST",
    key: ADMIN,
    json: { name: `${kind} test key`, kind, ...(scopes ? { scopes } : {}) },
  })
  if (response.status !== 200) throw new Error(`create key: ${response.status} ${await response.text()}`)
  return await json<{ key: string; apiKey: { id: string } }>(response)
}
