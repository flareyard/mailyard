/**
 * Notifications end to end against a running Mailyard, in real Chrome: turn them on from Settings, receive a
 * real push, follow it into the open app without a reload, and stop when signing out.
 *
 *   MAILYARD_E2E_BASE=http://127.0.0.1:8787 MAILYARD_E2E_KEY=… bun e2e/notifications.e2e.ts
 *
 * It needs installed Chrome (Playwright's Chromium has no push service) and the internet: the push goes
 * through Google's service, encrypted. Use a local `wrangler dev` with a throwaway key, never production's.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromium } from "@playwright/test"

const base = process.env.MAILYARD_E2E_BASE ?? "http://127.0.0.1:8787"
const key = process.env.MAILYARD_E2E_KEY
if (!key) throw new Error("Set MAILYARD_E2E_KEY (a local key, never production's).")
const shot = process.env.MAILYARD_E2E_SHOT

const step = (s: string) => console.log(`✓ ${s}`)
const check = (ok: unknown, s: string) => {
  if (!ok) throw new Error(s)
  step(s)
}

// Push needs a profile: a private window has no push service.
const profile = mkdtempSync(join(tmpdir(), "mailyard-push-"))
const context = await chromium.launchPersistentContext(profile, {
  channel: "chrome",
  chromiumSandbox: true,
  // Playwright turns this networking off, and push goes through it.
  ignoreDefaultArgs: ["--disable-background-networking"],
  viewport: { width: 1280, height: 900 },
})
try {
  await context.grantPermissions(["notifications"], { origin: base })
  const page = context.pages()[0] ?? (await context.newPage())
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(String(e)))
  await page.goto(`${base}/sign-in`)
  await page.getByLabel("Access key").fill(key)
  await page.getByRole("button", { name: "Sign in with key" }).click()
  await page.waitForURL((u) => !u.pathname.startsWith("/sign-in"))

  await page.goto(`${base}/settings/notifications`)
  // A brand-new profile registers with Google first, which can outlast the app's own limit; it then says so
  // and offers the button again.
  const test = page.getByRole("button", { name: "Send a test" })
  for (let i = 0; i < 4 && !(await test.isVisible()); i++) {
    await page.getByRole("button", { name: "Turn on notifications" }).click()
    await test.or(page.getByText("Notifications weren’t turned on")).first().waitFor({ timeout: 65_000 })
  }
  check(
    await page.getByText("This browser", { exact: true }).last().isVisible(),
    "turned on, and listed as this browser",
  )

  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))
  // The worker's own globals; this file is typed for a page.
  type Shown = { title: string; body: string; close(): void }
  type Scope = {
    registration: { getNotifications(): Promise<Shown[]> }
    dispatchEvent(e: Event): boolean
    NotificationEvent: new (type: string, init: { notification: Shown }) => Event
  }
  await page.evaluate(() => Object.assign(window, { stayed: true }))
  if (shot) await page.screenshot({ path: shot, fullPage: true })
  // Chrome keeps one on screen for a few seconds, so it's read and clicked as soon as it's there.
  const receive = () =>
    worker.evaluate(async () => {
      const scope = globalThis as unknown as Scope
      for (let i = 0; i < 100; i++) {
        const [notification] = await scope.registration.getNotifications()
        if (notification) {
          const { title, body } = notification
          scope.dispatchEvent(new scope.NotificationEvent("notificationclick", { notification }))
          return { title, body }
        }
        await new Promise((r) => setTimeout(r, 200))
      }
      return null
    })
  let got: Awaited<ReturnType<typeof receive>> = null
  for (let i = 0; i < 3 && !got; i++) {
    const arriving = receive()
    await test.click()
    got = await arriving
  }
  check(got?.body === "Notifications work.", "a real push arrived, was decrypted and shown")
  await page.waitForURL(`${base}/`)
  check(
    await page.evaluate(() => "stayed" in window),
    "clicking it moved the open app there without a reload",
  )

  await page.goto(`${base}/?alerts=open`)
  const drawer = page.getByRole("dialog", { name: "Alerts" })
  await drawer.getByRole("heading", { name: "Alerts" }).waitFor()
  if (shot) await page.screenshot({ path: shot.replace(/(\.png)?$/, "-alerts.png") })
  await page.waitForURL((u) => !u.search.includes("alerts"))
  step("an alert's link opens the alerts drawer")
  await page.keyboard.press("Escape")

  await page.locator("button.me").click()
  await page.getByRole("menuitem", { name: "Sign out" }).click()
  await page.waitForURL(/signed-out/)
  const subscribed = await page.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration("/")
    return (await r?.pushManager.getSubscription()) != null
  })
  const left = await fetch(`${base}/v1/push/subscriptions`, { headers: { authorization: `Bearer ${key}` } })
  const { subscriptions } = (await left.json()) as { subscriptions: unknown[] }
  check(!subscribed && subscriptions.length === 0, "signing out ended it, here and in the API")
  if (errors.length) throw new Error(`page errors: ${errors.join("; ")}`)
} finally {
  await context.close()
  rmSync(profile, { recursive: true, force: true })
}
