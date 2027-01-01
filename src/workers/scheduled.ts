import * as Effect from "effect/Effect"
import { sweepAutomations } from "../automations/runs.ts"
import type { Env } from "../Bindings.ts"
import { sweepAlerts } from "../domain/alertSweep.ts"
import { pruneKeyUsage } from "../domain/apiKeys.ts"
import { watchEventCoverage } from "../domain/eventCoverage.ts"
import { pruneHourlyStats } from "../domain/insights.ts"
import { purgeSystemCopies, sweepStrandedSends } from "../domain/outbox.ts"
import { snapshotAudience } from "../domain/overview.ts"
import { pruneSessions } from "../domain/sessions.ts"
import { watchStorage } from "../domain/storageWatch.ts"
import { syncWithCloudflare } from "../domain/suppressions.ts"
import { sweepStrandedDeliveries } from "../domain/webhooks.ts"
import { ensureDeletionStarted } from "../domain/workspaceDeletion.ts"
import { pruneOAuth } from "../oauth/grants.ts"
import { deletionInstanceId } from "../workflows/workspaceDeletion.ts"
import { runtimeFor } from "./inbound.ts"
import { replayParked } from "./parked.ts"

/**
 * First of all: can the database save? If not, the owner is told by email (nothing below can raise an
 * alert). If it can, queue messages set aside while it couldn't go back on their queues.
 */
const checkStorage = watchStorage().pipe(
  Effect.tap((state) =>
    state === "ok" ? Effect.void : Effect.logError(`cron: the database refuses writes (${state})`),
  ),
  Effect.flatMap((state) => (state === "ok" ? replayParked() : Effect.succeed(0))),
  Effect.tap((n) => (n > 0 ? Effect.logInfo(`cron: ${n} set-aside messages queued again`) : Effect.void)),
  Effect.catchCause((cause) => Effect.logError("cron: storage check failed", cause)),
)

/**
 * The hourly cron: checks that the database saves, then that every sending domain's delivery events are reaching Mailyard, sweeps
 * automations (date triggers whose hour it is; segment triggers at 02:00 UTC), and syncs the
 * suppression list with Cloudflare's when Mailyard can read it, then sweeps the alerts whose
 * condition is a state (src/domain/alertSweep.ts).
 */
export const handleScheduled = (env: Env) =>
  runtimeFor(env).runPromise(
    checkStorage
      .pipe(
        Effect.andThen(sweepAutomations()),
        Effect.tap((report) => Effect.logInfo(`cron: automations ${report.join(", ") || "nothing due"}`)),
        Effect.catchCause((cause) => Effect.logError("cron: automation sweep failed", cause)),
        Effect.andThen(watchEventCoverage()),
        Effect.tap((coverage) =>
          Effect.logInfo(
            `cron: delivery events ${coverage.map((c) => `${c.domain}=${c.status}`).join(", ") || "no sending domains"}`,
          ),
        ),
        Effect.catchCause((cause) => Effect.logError("cron: delivery-events watchdog failed", cause)),
        Effect.andThen(syncWithCloudflare()),
        Effect.tap((sync) =>
          Effect.logInfo(
            sync.connected
              ? `cron: suppressions synced, ${sync.adopted} adopted, ${sync.cloudflareOnly} Cloudflare-only${sync.error ? ` (${sync.error})` : ""}`
              : "cron: suppressions not synced (Cloudflare's list isn't readable)",
          ),
        ),
        Effect.catchCause((cause) => Effect.logError("cron: suppression sync failed", cause)),
        Effect.andThen(sweepAlerts()),
        Effect.tap((report) =>
          report.some((r) => r.endsWith("failed"))
            ? Effect.logError(`cron: alerts ${report.join(", ")}`)
            : Effect.logInfo(`cron: alerts ${report.join(", ")}`),
        ),
        Effect.catchCause((cause) => Effect.logError("cron: alert sweep failed", cause)),
        Effect.andThen(snapshotAudience()),
        Effect.catchCause((cause) => Effect.logError("cron: audience snapshot failed", cause)),
        Effect.andThen(pruneKeyUsage()),
        Effect.andThen(pruneHourlyStats()),
        Effect.catchCause((cause) => Effect.logError("cron: key usage prune failed", cause)),
        Effect.andThen(pruneSessions()),
        Effect.catchCause((cause) => Effect.logError("cron: session prune failed", cause)),
        Effect.asVoid,
      )
      .pipe(
        Effect.andThen(sweepStrandedSends()),
        Effect.tap((s) =>
          s.requeued + s.unconfirmed > 0
            ? Effect.logWarning(
                `cron: stranded sends, ${s.requeued} queued again, ${s.unconfirmed} closed as unconfirmed`,
              )
            : Effect.void,
        ),
        Effect.catchCause((cause) => Effect.logError("cron: stranded sends not swept", cause)),
        Effect.andThen(sweepStrandedDeliveries()),
        Effect.tap((s) =>
          s.requeued + s.closed > 0
            ? Effect.logWarning(
                `cron: stranded webhooks, ${s.requeued} queued again, ${s.closed} closed as dead letters`,
              )
            : Effect.void,
        ),
        Effect.catchCause((cause) => Effect.logError("cron: stranded webhooks not swept", cause)),
        Effect.andThen(purgeSystemCopies()),
        Effect.catchCause((cause) => Effect.logError("cron: system mail copies not purged", cause)),
        Effect.andThen(pruneOAuth()),
        Effect.catchCause((cause) => Effect.logError("cron: oauth prune failed", cause)),
      )
      .pipe(
        Effect.andThen(
          ensureDeletionStarted(async (requestedAt, deletesAt) => {
            const instance = await env.WORKSPACE_DELETION_WORKFLOW.create({
              id: deletionInstanceId(requestedAt),
              params: { deletesAt },
            })
            ;(instance as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.()
          }),
        ),
        Effect.catchCause((cause) => Effect.logError("cron: workspace deletion check failed", cause)),
      ),
  )
