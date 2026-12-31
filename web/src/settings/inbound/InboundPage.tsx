/**
 * Settings → Undelivered mail: what Mailyard received that is in no mailbox, why, and a retry
 * (`GET /v1/inbound`, `POST /v1/inbound/{id}/reprocess`). The `inbound_undelivered` alert opens it. The view
 * and the page are in the URL. Each message keeps its raw copy, so trying again loses nothing.
 */
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { getRouteApi, Link } from "@tanstack/react-router"
import { api, unwrap } from "../../api/client.ts"
import { Empty, Time } from "../../ops/kit.tsx"
import { toast } from "../../ops/toast.tsx"
import { Icon } from "../../ui/icons.tsx"
import { Panel } from "../../ui/Panel.tsx"
import { SectionHead } from "../integrations/common.tsx"
import {
  apiQuery,
  canRetry,
  type Inbound,
  type InboundSearch,
  reasonOf,
  statusOf,
  VIEWS,
  type View,
} from "./logic.ts"

const route = getRouteApi("/_app/settings/inbound")

const EMPTY: Record<View, { title: string; body: string }> = {
  undelivered: {
    title: "All mail reached a mailbox",
    body: "Mail Mailyard accepts but can’t file shows up here, and an alert opens.",
  },
  rejected: {
    title: "Nothing was refused",
    body: "Mail for an address that doesn’t exist is refused, and its sender is told.",
  },
  all: { title: "No mail received yet", body: "Every message Cloudflare hands to Mailyard is listed here." },
}

export function InboundPage() {
  const search = route.useSearch()
  const navigate = route.useNavigate()
  const view = search.view ?? "undelivered"
  const keep = search.fx ? { fx: search.fx } : {}
  const viewSearch = (v: View): InboundSearch => ({ ...keep, ...(v === "undelivered" ? {} : { view: v }) })
  const q = useQuery({
    queryKey: ["inbound", apiQuery(search)],
    queryFn: () => unwrap(api.GET("/v1/inbound", { params: { query: apiQuery(search) } })),
    placeholderData: keepPreviousData,
  })
  return (
    <>
      <SectionHead
        title="Undelivered mail"
        sub="Mail that arrived but isn’t in any mailbox. Every message is kept, so you can try again."
      />
      {/* biome-ignore lint/a11y/useSemanticElements: the design's .seg control is a styled div group, not a fieldset */}
      <div className="seg" role="group" aria-label="Which mail" style={{ alignSelf: "flex-start" }}>
        {VIEWS.map((v) => (
          <button
            key={v.value}
            type="button"
            aria-pressed={view === v.value}
            onClick={() => navigate({ search: viewSearch(v.value) })}
          >
            {v.label}
          </button>
        ))}
      </div>
      <Panel
        id="inbound"
        title={VIEWS.find((v) => v.value === view)?.label ?? "Mail"}
        endpoint="GET /v1/inbound?status=&cursor=&limit= · POST /v1/inbound/{id}/reprocess"
        query={q}
        meta="Newest first"
        isEmpty={(d) => d.messages.length === 0}
        empty={
          <Empty icon="check-circle" title={search.cursor ? "No older mail" : EMPTY[view].title}>
            {search.cursor ? "That’s the end of this list." : EMPTY[view].body}
          </Empty>
        }
      >
        {(d) => (
          <div className="table-wrap rtable-wrap">
            <table className="rtable">
              <thead>
                <tr>
                  <th>Message</th>
                  <th>Why</th>
                  <th>Received</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {d.messages.map((m) => (
                  <Row key={m.id} m={m} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {search.cursor || q.data?.nextCursor ? (
        <div className="cluster" style={{ justifyContent: "flex-end" }}>
          {search.cursor ? (
            <Link className="btn btn-secondary btn-sm" to="/settings/inbound" search={viewSearch(view)}>
              Newest
            </Link>
          ) : null}
          {q.data?.nextCursor ? (
            <Link
              className="btn btn-secondary btn-sm"
              to="/settings/inbound"
              search={{ ...viewSearch(view), cursor: q.data.nextCursor }}
            >
              Older
            </Link>
          ) : null}
        </div>
      ) : null}
    </>
  )
}

function Row({ m }: { m: Inbound }) {
  const qc = useQueryClient()
  const retry = useMutation({
    mutationFn: () => unwrap(api.POST("/v1/inbound/{id}/reprocess", { params: { path: { id: m.id } } })),
    onSuccess: (now) => {
      if (now.status === "filed" || now.status === "consumed")
        toast({ title: now.status === "filed" ? "Delivered to its mailbox" : "Handled" })
      else toast({ title: "Still not delivered", sub: reasonOf(now), tone: "bad" }, 10_000)
      void qc.invalidateQueries({ queryKey: ["inbound"] })
      void qc.invalidateQueries({ queryKey: ["alerts"] })
    },
    onError: (e) =>
      toast({ title: "Couldn’t try again", sub: e instanceof Error ? e.message : undefined, tone: "bad" }),
  })
  const status = statusOf(m)
  const subject = m.subject || (m.fromAddress ? "(no subject)" : "Not read yet")
  return (
    <tr>
      <td className="is-head">
        <div className="cell-main">
          <span style={{ color: "var(--my-fg)", overflowWrap: "anywhere" }}>{subject}</span>
          <span className="cell-sub" style={{ overflowWrap: "anywhere" }}>
            {m.fromAddress ?? (m.envelopeFrom || "Unknown sender")} to {m.envelopeTo}
          </span>
        </div>
      </td>
      <td data-label="Why">
        <div className="stack stack-4">
          <span className={`pill ${status.pill}`} style={{ alignSelf: "flex-start" }}>
            <span className="dot" />
            {status.label}
          </span>
          <span className="t-small">{reasonOf(m)}</span>
          {m.error && !reasonOf(m).includes(m.error) ? (
            <span className="t-small muted mono" style={{ overflowWrap: "anywhere" }}>
              {m.error}
            </span>
          ) : null}
        </div>
      </td>
      <td className="nowrap" data-label="Received">
        <Time value={m.receivedAt} />
      </td>
      <td>
        {canRetry(m) ? (
          <button
            className="btn btn-secondary btn-sm"
            type="button"
            disabled={retry.isPending}
            onClick={() => retry.mutate()}
            aria-label={`Try again: ${subject}, to ${m.envelopeTo}`}
          >
            <Icon name="refresh" />
            {retry.isPending ? "Trying…" : "Try again"}
          </button>
        ) : null}
      </td>
    </tr>
  )
}
