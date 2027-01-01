// @vitest-environment jsdom
/** A browser's notifications start only once the API knows, and end with the session that started them. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

let owned: { id: string }[] = []
let refuse = false
vi.stubGlobal(
  "fetch",
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init)
    const path = new URL(req.url).pathname
    if (path === "/v1/push/vapid-key") return Response.json({ publicKey: "BKey" })
    if (refuse) return Response.json({ _tag: "InternalError", message: "down" }, { status: 500 })
    if (req.method === "POST") {
      const id = `psh_${owned.length + 1}`
      owned.push({ id })
      return Response.json({ id, device: null, service: "push.test", createdAt: 1, lastSentAt: null })
    }
    owned = owned.filter((s) => !path.endsWith(s.id))
    return Response.json({ deleted: path })
  }),
)
const { deviceName, keepOnlyFor, leaveBrowser, NotAllowed, thisBrowser, turnOn } = await import(
  "./browser.ts"
)

/** One browser: its permission, its one subscription and its Cache Storage. */
let subscribed = false
let answer: NotificationPermission = "granted"
const stored = new Map<string, Response>()

beforeEach(() => {
  owned = []
  refuse = false
  subscribed = false
  answer = "granted"
  stored.clear()
  const subscription = {
    toJSON: () => ({ endpoint: "https://push.test/1", keys: { p256dh: "p", auth: "a" } }),
    unsubscribe: async () => {
      subscribed = false
      return true
    },
  }
  const registration = {
    pushManager: {
      getSubscription: async () => (subscribed ? subscription : null),
      subscribe: async () => {
        subscribed = true
        return subscription
      },
    },
  }
  vi.stubGlobal("PushManager", class {})
  vi.stubGlobal("Notification", {
    get permission() {
      return answer
    },
    requestPermission: async () => answer,
  })
  vi.stubGlobal("caches", {
    open: async () => ({
      match: async (k: string) => stored.get(k)?.clone(),
      put: async (k: string, r: Response) => void stored.set(k, r),
    }),
    delete: async () => {
      stored.clear()
      return true
    },
  })
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      register: async () => registration,
      ready: Promise.resolve(registration),
      getRegistration: async () => registration,
    },
  })
})
afterEach(() => vi.clearAllMocks())

describe("this browser's notifications", () => {
  it("turns on, and is known as this browser afterwards", async () => {
    expect(await thisBrowser()).toBeNull()
    const record = await turnOn("mem_ada")
    expect(record).toMatchObject({ id: "psh_1", owner: "mem_ada" })
    expect(await thisBrowser()).toEqual(record)
    expect(owned).toEqual([{ id: "psh_1" }])
  })
  it("stays off when permission is refused, or when the API can't be told", async () => {
    answer = "denied"
    await expect(turnOn("mem_ada")).rejects.toBeInstanceOf(NotAllowed)
    answer = "granted"
    refuse = true
    await expect(turnOn("mem_ada")).rejects.toThrow()
    expect(subscribed).toBe(false)
    expect(await thisBrowser()).toBeNull()
  })
  it("says so when the browser's push service never answers", async () => {
    const registration = await navigator.serviceWorker.ready
    registration.pushManager.subscribe = () => new Promise(() => {})
    await expect(turnOn("mem_ada", null, 20)).rejects.toThrow(/couldn’t reach its notification service/)
    expect(await thisBrowser()).toBeNull()
  })
  it("stops on sign-out, here and in the API", async () => {
    await turnOn("mem_ada")
    await leaveBrowser()
    expect(subscribed).toBe(false)
    expect(owned).toEqual([])
    expect(await thisBrowser()).toBeNull()
  })
  it("never holds sign-out up", async () => {
    await turnOn("mem_ada")
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistration: () => new Promise(() => {}) },
    })
    const start = Date.now()
    await leaveBrowser(30)
    expect(Date.now() - start).toBeLessThan(2000)
  })
  it("moves to the new session when the same person signs in again, and only then", async () => {
    await turnOn("mem_ada", "ses_1")
    await keepOnlyFor("mem_ada", "ses_1")
    expect(owned).toHaveLength(1)
    await keepOnlyFor("mem_ada", "ses_2")
    expect(owned).toHaveLength(2)
    expect(await thisBrowser()).toMatchObject({ owner: "mem_ada", session: "ses_2" })
  })

  it("stops for the last person when someone else signs in, and carries on for the same one", async () => {
    await turnOn("mem_ada")
    await keepOnlyFor("mem_ada")
    expect(subscribed).toBe(true)
    await keepOnlyFor("mem_ben")
    expect(subscribed).toBe(false)
    expect(await thisBrowser()).toBeNull()
  })
})

it("names a browser by what tells it apart", () => {
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)"
  expect(deviceName(`${mac} Version/18.0 Safari/605.1.15`)).toBe("Safari on Mac")
  expect(deviceName(`${mac} Version/18.0 Safari/605.1.15`, 5)).toBe("Safari on iPad")
  expect(deviceName("Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36 Edg/140.0")).toBe(
    "Edge on Windows",
  )
  expect(deviceName("Mozilla/5.0 (Linux; Android 15) Chrome/140.0 Mobile Safari/537.36")).toBe(
    "Chrome on Android",
  )
  expect(deviceName("curl/8")).toBe("A browser")
})
