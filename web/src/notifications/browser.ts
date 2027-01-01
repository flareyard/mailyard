/**
 * This browser's side of Web Push (HAL-3369): the service worker (`public/sw.js`), the permission, the
 * subscription, and a record of which subscription is this browser's and whose it is. The record lives in
 * Cache Storage because the service worker needs it too, when the browser replaces a subscription by itself.
 */
import { api, unwrap } from "../api/client.ts"
import type { Me } from "../auth/session.ts"

const RECORD_CACHE = "mailyard-push"
const RECORD = "/push-record"

/** `session`: the one the API was last told of. It stops these notifications when that session is ended. */
export type PushRecord = { id: string; owner: string; device: string; session?: string | null }

/** `install`: an iPhone or iPad, where only an app on the Home Screen can get notifications. */
export type Support = "yes" | "install" | "no"

export function pushSupport(): Support {
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) return "yes"
  const ios =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  return ios ? "install" : "no"
}

/** Who the API files this session's subscriptions under: a person, a key, or the admin key. */
export const ownerOf = (me: Me): string => me.user?.id ?? me.key?.id ?? me.via

/** "Chrome on Windows": enough to tell your browsers apart in the list. */
export function deviceName(ua: string, touchPoints = 0): string {
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Firefox\/|FxiOS/.test(ua)
        ? "Firefox"
        : /Chrome\/|CriOS/.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : "A browser"
  const system = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Windows/.test(ua)
          ? "Windows"
          : /Macintosh/.test(ua)
            ? "Mac"
            : /CrOS/.test(ua)
              ? "ChromeOS"
              : /Linux/.test(ua)
                ? "Linux"
                : null
  return system ? `${browser} on ${system}` : browser
}

export async function readRecord(): Promise<PushRecord | null> {
  try {
    const hit = await (await caches.open(RECORD_CACHE)).match(RECORD)
    return hit ? ((await hit.json()) as PushRecord) : null
  } catch {
    return null
  }
}

const writeRecord = async (r: PushRecord) => (await caches.open(RECORD_CACHE)).put(RECORD, Response.json(r))

const currentSubscription = async () => {
  const registration = await navigator.serviceWorker.getRegistration("/")
  return (await registration?.pushManager.getSubscription()) ?? null
}

/** Drops this browser's subscription and its record. The API drops its half when a push next fails. */
async function forget() {
  await (await currentSubscription())?.unsubscribe()
  await caches.delete(RECORD_CACHE)
}

/** The record, when this browser really is subscribed; what's left of one that isn't is cleared. */
export async function thisBrowser(): Promise<PushRecord | null> {
  if (pushSupport() !== "yes") return null
  const record = await readRecord()
  if (!record) return null
  if (Notification.permission === "granted" && (await currentSubscription())) return record
  await caches.delete(RECORD_CACHE)
  return null
}

export class NotAllowed extends Error {
  constructor(readonly permission: NotificationPermission) {
    super(
      permission === "denied"
        ? "This browser blocks notifications from Mailyard."
        : "The browser’s question was closed without an answer.",
    )
  }
}

/**
 * The browser asks its maker's push service for an address. The first time ever that took Chrome 25 s
 * (measured 2027-01-01); on a network that blocks the service it waits forever.
 */
async function reached(asked: Promise<PushSubscription>, waitMs: number): Promise<PushSubscription> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<"late">((r) => {
    timer = setTimeout(() => r("late"), waitMs)
  })
  const first = await Promise.race([asked, late]).finally(() => clearTimeout(timer))
  if (first !== "late") return first
  // Should it answer after all, nobody is waiting for it.
  asked.then((s) => s.unsubscribe()).catch(() => undefined)
  throw new Error(
    "The browser couldn’t reach its notification service. A firewall or VPN may be blocking it.",
  )
}

/** Tells the API about this browser's subscription; it files it under the session asking. */
async function register(subscription: PushSubscription, owner: string, session: string | null) {
  const { endpoint, keys } = subscription.toJSON()
  const device = deviceName(navigator.userAgent, navigator.maxTouchPoints)
  const saved = await unwrap(
    api.POST("/v1/push/subscriptions", {
      body: {
        endpoint: endpoint ?? "",
        keys: { p256dh: keys?.p256dh ?? "", auth: keys?.auth ?? "" },
        device,
      },
    }),
  )
  const record = { id: saved.id, owner, device, session }
  await writeRecord(record)
  return record
}

/** Asks for permission, subscribes, and tells the API. Call it from a click: browsers ignore it otherwise. */
export async function turnOn(
  owner: string,
  session: string | null = null,
  waitMs = 60_000,
): Promise<PushRecord> {
  const permission = await Notification.requestPermission()
  if (permission !== "granted") throw new NotAllowed(permission)
  await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" })
  const { pushManager } = await navigator.serviceWorker.ready
  const { publicKey } = await unwrap(api.GET("/v1/push/vapid-key"))
  // One made with another key (the database was replaced) can't be reused; start again.
  await (await pushManager.getSubscription())?.unsubscribe()
  const subscription = await reached(
    pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey }),
    waitMs,
  )
  try {
    return await register(subscription, owner, session)
  } catch (e) {
    await subscription.unsubscribe()
    throw e
  }
}

export async function turnOff(record: PushRecord): Promise<void> {
  await forget()
  // Already gone there is what was asked for.
  const { error, response } = await api.DELETE("/v1/push/subscriptions/{id}", {
    params: { path: { id: record.id } },
  })
  if (error && response.status !== 404) throw new Error("Mailyard couldn’t be told, but this browser is off.")
}

/** Before signing out: this browser stops hearing about mail it can no longer open. Never holds sign-out up. */
export async function leaveBrowser(waitMs = 3000): Promise<void> {
  const off = (async () => {
    const record = await thisBrowser()
    if (record) await turnOff(record)
  })().catch(() => undefined)
  await Promise.race([off, new Promise((r) => setTimeout(r, waitMs))])
}

/**
 * Someone else signed in here without the last person signing out: that person's notifications stop.
 * The same person signed in again: theirs move to the new session, so ending it from elsewhere stops them.
 */
export async function keepOnlyFor(owner: string, session: string | null = null): Promise<void> {
  if (pushSupport() !== "yes") return
  const record = await readRecord()
  if (!record) return
  if (record.owner !== owner) return forget()
  if (!session || record.session === session) return
  const subscription = await currentSubscription()
  if (subscription) await register(subscription, owner, session)
}

/** Follows a clicked notification inside the open app. Returns the way to stop listening. */
export function onNotificationOpen(go: (path: string) => void): () => void {
  if (!("serviceWorker" in navigator)) return () => {}
  const listen = (e: MessageEvent) => {
    const d = e.data as { type?: string; url?: string } | null
    if (d?.type === "mailyard:open" && d.url?.startsWith("/") && !d.url.startsWith("//")) go(d.url)
  }
  navigator.serviceWorker.addEventListener("message", listen)
  // Messages sent before the page was ready wait until this.
  navigator.serviceWorker.startMessages()
  return () => navigator.serviceWorker.removeEventListener("message", listen)
}
