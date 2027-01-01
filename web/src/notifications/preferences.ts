/** What someone hears about (`/v1/push/preferences`): pure changes to it, and the queries the page makes. */
import { queryOptions } from "@tanstack/react-query"
import { api, unwrap } from "../api/client.ts"
import type { Ok } from "../settings/queries.ts"

export type Preferences = Ok<"/v1/push/preferences">
export type Subscription = Ok<"/v1/push/subscriptions">["subscriptions"][number]
export type Notify = Preferences["mailboxes"][number]["notify"]

export const preferencesQuery = queryOptions({
  queryKey: ["push", "preferences"],
  queryFn: () => unwrap(api.GET("/v1/push/preferences")),
})

export const subscriptionsQuery = queryOptions({
  queryKey: ["push", "subscriptions"],
  queryFn: () => unwrap(api.GET("/v1/push/subscriptions")),
})

/** A mailbox that isn't listed is `all`. */
export const notifyFor = (p: Preferences, mailboxId: string): Notify =>
  p.mailboxes.find((m) => m.mailboxId === mailboxId)?.notify ?? "all"

export const withNotify = (p: Preferences, mailboxId: string, notify: Notify): Preferences => ({
  ...p,
  mailboxes: [
    ...p.mailboxes.filter((m) => m.mailboxId !== mailboxId),
    ...(notify === "all" ? [] : [{ mailboxId, notify }]),
  ],
})
