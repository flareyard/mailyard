/**
 * Settings → Notifications (HAL-3369; design: mail push-enable and push-settings): turn them on for this
 * browser, see the browsers that get them, and choose what to hear about. Personal, so every role opens it.
 * Each choice saves by itself.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { api, unwrap } from "../api/client.ts"
import { useMe } from "../auth/session.ts"
import {
  NotAllowed,
  ownerOf,
  type PushRecord,
  pushSupport,
  thisBrowser,
  turnOff,
  turnOn,
} from "../notifications/browser.ts"
import {
  type Notify,
  notifyFor,
  type Preferences,
  preferencesQuery,
  type Subscription,
  subscriptionsQuery,
  withNotify,
} from "../notifications/preferences.ts"
import { BuiltPill, Empty, Time } from "../ops/kit.tsx"
import { canOpenAdmin } from "../ops/roles.ts"
import { toast } from "../ops/toast.tsx"
import { Icon } from "../ui/icons.tsx"
import { Panel } from "../ui/Panel.tsx"
import { mailboxesQuery } from "./queries.ts"
import { SectionHead } from "./ui.tsx"

const RECORD_KEY = ["push", "this-browser"]
const said = (e: unknown) => (e instanceof Error ? e.message : undefined)

export function NotificationsPage() {
  const subscriptions = useQuery(subscriptionsQuery)
  const record = useQuery({ queryKey: RECORD_KEY, queryFn: thisBrowser, staleTime: 0 })
  const list = subscriptions.data?.subscriptions ?? []
  // Removed from another browser's list, this one is off, whatever it still remembers.
  const mine = record.data && list.some((s) => s.id === record.data?.id) ? record.data : null
  return (
    <>
      <SectionHead
        title="Notifications"
        sub="Hear about new mail when Mailyard isn’t open. These are your own; nobody else’s change."
      />
      <ThisBrowser record={mine} ready={!record.isPending && !subscriptions.isPending} />
      <Browsers mine={mine} />
      <WhatYouHear />
    </>
  )
}

function ThisBrowser({ record, ready }: { record: PushRecord | null; ready: boolean }) {
  const qc = useQueryClient()
  const me = useMe().data
  const support = pushSupport()
  const refresh = () => qc.invalidateQueries({ queryKey: ["push"] })
  const on = useMutation({
    mutationFn: () => {
      if (!me) throw new Error("Not signed in.")
      return turnOn(ownerOf(me))
    },
    onSuccess: () => toast({ title: "Notifications are on", sub: "Send a test to see one" }),
    onSettled: refresh,
  })
  const off = useMutation({
    mutationFn: turnOff,
    onSuccess: () => toast({ title: "Notifications are off in this browser" }),
    onError: (e) => toast({ title: "Not fully turned off", sub: said(e), tone: "bad" }),
    onSettled: refresh,
  })
  const test = useMutation({
    mutationFn: () => unwrap(api.POST("/v1/push/test")),
    onSuccess: (r) => {
      const sent = Number(r.sent)
      toast(
        sent
          ? {
              title: `Test sent to ${sent} browser${sent === 1 ? "" : "s"}`,
              sub: "Nothing showing? Check that your system allows notifications from this browser",
            }
          : { title: "The test wasn’t delivered", sub: "Turn notifications off and on again", tone: "bad" },
      )
    },
    onError: (e) => toast({ title: "The test wasn’t sent", sub: said(e), tone: "bad" }),
    onSettled: refresh,
  })
  const blocked =
    support === "yes" &&
    (Notification.permission === "denied" ||
      (on.error instanceof NotAllowed && on.error.permission === "denied"))

  return (
    <section
      className="panel"
      aria-labelledby="h-this-browser"
      data-endpoint="GET /v1/push/vapid-key · POST /v1/push/subscriptions · DELETE /v1/push/subscriptions/{id} · POST /v1/push/test (built, HAL-3369)"
    >
      <header className="panel-head">
        <h2 className="panel-title" id="h-this-browser">
          This browser
        </h2>
        <div className="cluster">
          {ready && support === "yes" ? (
            <span className={`pill ${record ? "pill-pass" : "pill-neutral"}`}>
              <span className="dot" />
              {record ? "On" : blocked ? "Blocked" : "Off"}
            </span>
          ) : null}
          <BuiltPill issue="HAL-3369" />
        </div>
      </header>
      <div className="panel-body">
        <div className="stack stack-12">
          {support === "install" ? (
            <div className="callout callout-info">
              <Icon name="info" />
              <span>
                <b>Add Mailyard to your Home Screen first.</b> On iPhone and iPad, only apps there can notify
                you. In Safari, tap Share, then Add to Home Screen, open Mailyard from there and come back to
                this page.
              </span>
            </div>
          ) : support === "no" ? (
            <div className="callout callout-info">
              <Icon name="info" />
              <span>
                <b>This browser can’t show notifications.</b> A private window often can’t either. Open
                Mailyard in another browser to turn them on.
              </span>
            </div>
          ) : blocked ? (
            <div className="callout callout-warn" role="status">
              <Icon name="warn" />
              <span>
                <b>This browser blocks notifications from Mailyard.</b> Only you can change that: open the
                site settings beside the address, allow notifications, then reload this page.
              </span>
            </div>
          ) : (
            <p className="muted">
              {record
                ? "You’ll hear about new mail here, even with Mailyard closed. Signing out turns this off."
                : "Your browser will ask for permission. You can turn this off again at any time."}
            </p>
          )}
          {on.isError && !blocked ? (
            <div className="callout callout-error" role="alert">
              <Icon name="warn" />
              <span>
                <b>Notifications weren’t turned on.</b> {said(on.error)}
              </span>
            </div>
          ) : null}
          {support === "yes" && !blocked ? (
            <div className="cluster">
              {record ? (
                <>
                  <button
                    className="btn btn-secondary"
                    type="button"
                    disabled={test.isPending}
                    onClick={() => test.mutate()}
                  >
                    <Icon name="bell" />
                    {test.isPending ? "Sending…" : "Send a test"}
                  </button>
                  <button
                    className="btn btn-danger-ghost"
                    type="button"
                    disabled={off.isPending}
                    onClick={() => off.mutate(record)}
                  >
                    {off.isPending ? "Turning off…" : "Turn off"}
                  </button>
                </>
              ) : (
                <button
                  className="btn btn-primary"
                  type="button"
                  disabled={!ready || !me || on.isPending}
                  onClick={() => on.mutate()}
                >
                  <Icon name="bell" />
                  {on.isPending ? "Turning on…" : "Turn on notifications"}
                </button>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </section>
  )
}

function Browsers({ mine }: { mine: PushRecord | null }) {
  const qc = useQueryClient()
  const q = useQuery(subscriptionsQuery)
  const remove = useMutation({
    mutationFn: async (s: Subscription) => {
      if (mine?.id === s.id) await turnOff(mine)
      else await unwrap(api.DELETE("/v1/push/subscriptions/{id}", { params: { path: { id: s.id } } }))
    },
    onSuccess: (_, s) => toast({ title: `Stopped notifying ${s.device ?? "that browser"}` }),
    onError: (e) => toast({ title: "Not removed", sub: said(e), tone: "bad" }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["push"] }),
  })
  return (
    <Panel
      id="push-browsers"
      title="Browsers that notify you"
      endpoint="GET /v1/push/subscriptions · DELETE /v1/push/subscriptions/{id} (built, HAL-3369)"
      query={q}
      isEmpty={(d) => d.subscriptions.length === 0}
      empty={
        <Empty icon="bell" title="No browser notifies you yet">
          Turn notifications on in each browser or phone you want to hear from. They show here.
        </Empty>
      }
    >
      {(d) => (
        <>
          <ul className="list">
            {d.subscriptions.map((s) => (
              <li key={s.id} className="list-row">
                <span className="grow">
                  <span className="row-title">{s.device ?? "Unknown browser"}</span>
                  <span className="row-sub">
                    Since <Time value={s.createdAt} mode="full" /> ·{" "}
                    {s.lastSentAt === null ? (
                      "nothing sent yet"
                    ) : (
                      <>
                        last sent <Time value={s.lastSentAt} />
                      </>
                    )}
                  </span>
                </span>
                {mine?.id === s.id ? (
                  <span className="pill pill-info">
                    <span className="dot" />
                    This browser
                  </span>
                ) : null}
                <button
                  className="btn btn-danger-ghost btn-sm"
                  type="button"
                  aria-label={`Stop notifying ${s.device ?? "this browser"}`}
                  disabled={remove.isPending && remove.variables?.id === s.id}
                  onClick={() => remove.mutate(s)}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
          <p className="hint" style={{ marginTop: 10 }}>
            Ending a session from Your sessions doesn’t stop its notifications. For a lost device, remove it
            here too.
          </p>
        </>
      )}
    </Panel>
  )
}

const CHOICES: { value: Notify; label: string }[] = [
  { value: "all", label: "All" },
  { value: "assigned", label: "Assigned to me" },
  { value: "off", label: "Off" },
]

function WhatYouHear() {
  const qc = useQueryClient()
  const me = useMe().data
  const q = useQuery(preferencesQuery)
  const mailboxes = useQuery(mailboxesQuery)
  const boxes = (mailboxes.data?.mailboxes ?? []).filter((m) => m.holdsMail)
  const save = useMutation({
    // One at a time and in order: each write carries every choice, so the last one has to land last.
    scope: { id: "push-preferences" },
    mutationFn: (next: Preferences) => unwrap(api.PUT("/v1/push/preferences", { body: next })),
    onError: (e) => {
      toast({ title: "Not saved", sub: said(e), tone: "bad" })
      qc.invalidateQueries({ queryKey: preferencesQuery.queryKey })
    },
  })
  const change = async (f: (p: Preferences) => Preferences) => {
    // A read on its way would put the old choice back on screen.
    await qc.cancelQueries({ queryKey: preferencesQuery.queryKey })
    const now = qc.getQueryData(preferencesQuery.queryKey)
    if (!now) return
    const next = f(now)
    qc.setQueryData(preferencesQuery.queryKey, next)
    save.mutate(next)
  }
  return (
    <Panel
      id="push-preferences"
      title="What you hear about"
      endpoint="GET /v1/push/preferences · PUT /v1/push/preferences (built, HAL-3369)"
      query={q}
      meta={<span role="status">{save.isPending ? "Saving…" : save.isSuccess ? "Saved" : ""}</span>}
    >
      {(p) => (
        <div className="stack stack-12">
          <p className="muted">
            For every browser above. A conversation handed to you always notifies you, unless its mailbox is
            off. Spam never does.
          </p>
          <div>
            {mailboxes.isError ? (
              <p className="field-error">Your mailboxes didn’t load, so their choices aren’t shown.</p>
            ) : null}
            {boxes.map((m) => (
              <div className="pref-row" key={m.id}>
                <span className="p-title mono">{m.address}</span>
                <span className="p-sub">{m.displayName ?? "New mail in this mailbox"}</span>
                {/* biome-ignore lint/a11y/useSemanticElements: the design's segmented control, as elsewhere */}
                <div className="seg" role="group" aria-label={`Notifications for ${m.address}`}>
                  {CHOICES.map((c) => (
                    <button
                      key={c.value}
                      type="button"
                      aria-pressed={notifyFor(p, m.id) === c.value}
                      onClick={() => change((x) => withNotify(x, m.id, c.value))}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
              </div>
            ))}
            {canOpenAdmin(me) ? (
              <div className="pref-row">
                <span className="p-title" id="push-alerts">
                  Alerts
                </span>
                <span className="p-sub">
                  When something in the workspace needs you, such as bounces rising
                </span>
                <label className="switch" style={{ gridRow: "1 / span 2", gridColumn: 2 }}>
                  <input
                    type="checkbox"
                    aria-labelledby="push-alerts"
                    checked={p.alerts}
                    onChange={(e) => {
                      const alerts = e.target.checked
                      change((x) => ({ ...x, alerts }))
                    }}
                  />
                </label>
              </div>
            ) : null}
            <div className="pref-row">
              <span className="p-title" id="push-hide">
                Hide who and what
              </span>
              <span className="p-sub">Notifications say only that mail arrived, for a shared screen</span>
              <label className="switch" style={{ gridRow: "1 / span 2", gridColumn: 2 }}>
                <input
                  type="checkbox"
                  aria-labelledby="push-hide"
                  checked={p.hideContent}
                  onChange={(e) => {
                    const hideContent = e.target.checked
                    change((x) => ({ ...x, hideContent }))
                  }}
                />
              </label>
            </div>
          </div>
          <div className="notif-demo">
            <span className="nd-cap">What a notification looks like (an example)</span>
            <div className="notif">
              <span className="n-icon" aria-hidden="true">
                <span>M</span>
              </span>
              <span className="n-title">{p.hideContent ? "New mail" : "Ada Lovelace"}</span>
              <span className="n-body">
                {p.hideContent ? "Open Mailyard to read it." : "Question about the spring timetable"}
              </span>
            </div>
          </div>
        </div>
      )}
    </Panel>
  )
}
