/**
 * Mailyard's service worker: shows notifications and opens what they are about, nothing else. It caches no
 * pages and answers no requests, so it can never serve an old app.
 *
 * What the API sends is `{ type, title, body, tag, url }` (src/push/notifications.ts), encrypted for this
 * browser. `src/notifications/browser.ts` registers it and keeps the record it reads below.
 */
const RECORD_CACHE = "mailyard-push"
const RECORD = "/push-record"

self.addEventListener("install", () => self.skipWaiting())

self.addEventListener("push", (event) => {
  let data = {}
  try {
    data = event.data?.json() ?? {}
  } catch {}
  event.waitUntil(
    self.registration.showNotification(data.title || "Mailyard", {
      body: data.body || "Open Mailyard to see what’s new.",
      icon: "/ui/brand/app-icon-192.png",
      ...(data.tag ? { tag: data.tag, renotify: true } : {}),
      data: { url: data.url || "/" },
    }),
  )
})

self.addEventListener("notificationclick", (event) => {
  event.notification.close()
  event.waitUntil(open(event.notification.data?.url))
})

/** Goes there in a Mailyard tab that's already open, without reloading it, or opens one. */
async function open(path) {
  const url = new URL(path || "/", self.location.origin)
  if (url.origin !== self.location.origin) return
  const tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
  const tab = tabs.find((t) => t.focused) ?? tabs.find((t) => t.visibilityState === "visible") ?? tabs[0]
  if (!tab) return self.clients.openWindow(url.href)
  tab.postMessage({ type: "mailyard:open", url: url.pathname + url.search })
  await tab.focus()
}

/** The browser replaced its subscription by itself: tell the API, or notifications would just stop. */
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(renew())
})

async function renew() {
  const cache = await caches.open(RECORD_CACHE)
  const record = await (await cache.match(RECORD))?.json()
  if (!record) return
  const key = await fetch("/v1/push/vapid-key")
  if (!key.ok) return
  const { publicKey } = await key.json()
  const subscription = await self.registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: publicKey,
  })
  const { endpoint, keys } = subscription.toJSON()
  const saved = await fetch("/v1/push/subscriptions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ endpoint, keys, device: record.device }),
  })
  if (!saved.ok) return
  const { id } = await saved.json()
  await cache.put(RECORD, Response.json({ ...record, id }))
}
