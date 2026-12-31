/**
 * The approval queue (design: agent-approvals, -empty, -loading, -error, -no-admin, agent-approval-reject;
 * HAL-3460, live): sends held from keys whose limits say `requireApproval`, with who asked and the whole
 * email. Approve says which version was read, so an edit nobody saw is refused; it can't be pressed until
 * the email is on screen. Reject takes a reason the agent reads on its next call. To change a held draft,
 * edit it in Mail, then approve it here.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { getRouteApi, Link } from "@tanstack/react-router"
import { Fragment, useState } from "react"
import { AgentsHead } from "../../agents/ui.tsx"
import { ApiError, api, unwrap } from "../../api/client.ts"
import { Gated } from "../../auth/NoPermission.tsx"
import { useMe } from "../../auth/session.ts"
import { fmtInt } from "../../lib/format.ts"
import { fmtBytes } from "../../ops/format.ts"
import { BuiltPill, Empty, Time } from "../../ops/kit.tsx"
import { Sheet } from "../../ops/Overlay.tsx"
import { isAdmin } from "../../ops/roles.ts"
import { toast } from "../../ops/toast.tsx"
import { DeviceFrame } from "../../transactional/templates/Preview.tsx"
import { Icon } from "../../ui/icons.tsx"
import { Panel } from "../../ui/Panel.tsx"
import { MutationError } from "./KeySheets.tsx"
import {
  type Approval,
  type Asked,
  agentsQuery,
  approvalQuery,
  approvalsQuery,
  type HeldDraft,
  heldDraftQuery,
  mcpKeysQuery,
} from "./queries.ts"
import "../../transactional/transactional.css"
import "./integrations.css"

const route = getRouteApi("/_app/agents/approvals")

export type ApprovalStatus = "pending" | "approved" | "rejected" | "failed"
const STATUSES: { key: ApprovalStatus; label: string }[] = [
  { key: "pending", label: "Waiting" },
  { key: "approved", label: "Approved" },
  { key: "rejected", label: "Rejected" },
  { key: "failed", label: "Failed" },
]

const WHO = "Owners and admins (or a key with the admin scope) decide held sends."

/** Names for the keys that asked: an agent's name when the key is an agent's, else the key's own name. */
function useAskers() {
  const agents = useQuery(agentsQuery)
  const keys = useQuery(mcpKeysQuery)
  const byKey = new Map<string, { name: string; agentId?: string }>()
  for (const k of keys.data?.keys ?? []) byKey.set(k.id, { name: k.name })
  for (const a of agents.data?.agents ?? []) if (a.key) byKey.set(a.key.id, { name: a.name, agentId: a.id })
  return byKey
}

export function Approvals() {
  const search = route.useSearch()
  const navigate = route.useNavigate()
  const status = search.status ?? "pending"
  const me = useMe().data
  const admin = isAdmin(me)
  const q = useQuery(approvalsQuery(status))
  const askers = useAskers()
  const keep = search.fx ? { fx: search.fx } : {}
  const rejecting = search.reject ? q.data?.approvals.find((a) => a.id === search.reject) : undefined
  const waiting = status === "pending" ? (q.data?.approvals.length ?? 0) : null

  return (
    <>
      <AgentsHead count={waiting ?? 0} />
      <div className="spread" style={{ marginBottom: 12, flexWrap: "wrap", gap: 12 }}>
        <span className="t-small muted">Sends an agent's limits held for a person to approve.</span>
        {/* biome-ignore lint/a11y/useSemanticElements: the design's segmented control */}
        <div className="seg" role="group" aria-label="Which sends">
          {STATUSES.map((s) => (
            <button
              key={s.key}
              type="button"
              aria-pressed={status === s.key}
              onClick={() =>
                navigate({ search: { ...keep, ...(s.key === "pending" ? {} : { status: s.key }) } })
              }
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>
      {admin ? null : (
        <div className="callout callout-info" style={{ marginBottom: 12 }}>
          <Icon name="lock" />
          <span>
            <b>You can see the queue but not decide it.</b> {WHO}
          </span>
        </div>
      )}
      <Panel
        id="approvals"
        title="Approval queue"
        endpoint="GET /v1/approvals?status= · POST /v1/approvals/{id}/approve|reject (built, HAL-3460)"
        query={q}
        meta={
          <span className="cluster">
            {waiting !== null && q.isSuccess ? <span>{fmtInt(waiting)} waiting</span> : null}
            <BuiltPill issue="HAL-3460" />
          </span>
        }
        isEmpty={(d) => d.approvals.length === 0}
        empty={
          status === "pending" ? (
            <Empty icon="check-circle" title="Nothing waiting">
              Agents with ‘require approval’ on hold their sends here.
            </Empty>
          ) : (
            <Empty
              icon="history"
              title={`No ${STATUSES.find((s) => s.key === status)?.label.toLowerCase()} sends`}
            >
              Decided sends are kept here with who decided and why.
            </Empty>
          )
        }
      >
        {(d) => (
          <div className="stack stack-12">
            {d.approvals.map((a) => (
              <ApprovalCard
                key={a.id}
                a={a}
                asker={askers.get(a.keyId)}
                admin={admin}
                onReject={() =>
                  navigate({
                    search: { ...keep, ...(search.status ? { status: search.status } : {}), reject: a.id },
                  })
                }
              />
            ))}
          </div>
        )}
      </Panel>
      {rejecting ? (
        <RejectSheet
          a={rejecting}
          asker={askers.get(rejecting.keyId)?.name ?? rejecting.keyId}
          onClose={() =>
            navigate({
              search: { ...keep, ...(search.status ? { status: search.status } : {}) },
              replace: true,
            })
          }
        />
      ) : null}
    </>
  )
}

export function ApprovalCard({
  a,
  asker,
  admin,
  onReject,
}: {
  a: Approval
  asker: { name: string; agentId?: string } | undefined
  admin: boolean
  onReject: () => void
}) {
  const qc = useQueryClient()
  const pending = a.status === "pending"
  const held = useHeld(a)
  const approve = useMutation({
    mutationFn: (seen: Seen) =>
      unwrap(api.POST("/v1/approvals/{id}/approve", { params: { path: { id: a.id } }, body: seen })),
    onSuccess: async (r) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["approvals"] }),
        qc.invalidateQueries({ queryKey: ["agents"] }),
      ])
      toast({
        title: r.status === "failed" ? "Approved, but the send failed" : "Approved and sent",
        sub:
          r.kind === "draft"
            ? "The draft still waits the undo window before it goes."
            : `To ${r.recipients.join(", ")}`,
        tone: r.status === "failed" ? "bad" : "ok",
      })
    },
    // Someone else decided it, or it was edited: either way what's on screen is out of date.
    onError: (e) =>
      e instanceof ApiError && e.status === 409
        ? qc.invalidateQueries({ queryKey: ["approvals"] })
        : undefined,
  })
  const changed = approve.error instanceof ApiError && approve.error.reason === "changed"
  const name = asker?.name ?? a.keyId
  const tool = a.kind === "draft" ? "send_draft" : "send_email"
  const m = held.message
  return (
    <article className="approval" aria-label={`${name}: ${m?.subject || a.subject || "(no subject)"}`}>
      <header className="spread" style={{ flexWrap: "wrap", gap: 8 }}>
        <span className="agent-name">
          {asker?.agentId ? (
            <Link to="/agents/$id" params={{ id: asker.agentId }}>
              <b>{name}</b>
            </Link>
          ) : (
            <b>{name}</b>
          )}{" "}
          {pending
            ? "wants to send"
            : a.status === "approved"
              ? "sent, with approval"
              : a.status === "rejected"
                ? "was refused"
                : "was approved, but failed"}
        </span>
        <span className="t-small muted">
          <Time value={a.createdAt} /> · <span className="mono">{tool}</span>
        </span>
      </header>
      <dl className="kv">
        <dt>From</dt>
        <dd>
          {(m?.from ?? a.from) ? (
            <span className="mono">{m?.from ?? a.from}</span>
          ) : (
            <span className="muted">The deploy’s default sender</span>
          )}
        </dd>
        <Addresses label="To" list={m?.to ?? a.recipients} />
        <Addresses label="Cc" list={m?.cc ?? []} />
        <Addresses label="Bcc" list={m?.bcc ?? []} />
        {m?.replyTo ? <Addresses label="Reply to" list={[m.replyTo]} /> : null}
        <dt>Subject</dt>
        <dd>{(m ? m.subject : a.subject) || <span className="muted">(no subject)</span>}</dd>
        {m?.template ? (
          <>
            <dt>Template</dt>
            <dd>
              {m.template.name}
              {m.template.version === null ? null : (
                <span className="muted"> · version {m.template.version}</span>
              )}
            </dd>
          </>
        ) : null}
        {Object.entries(m?.headers ?? {}).map(([k, v]) => (
          <Fragment key={k}>
            <dt>{k}</dt>
            <dd>
              <span className="mono">{v}</span>
            </dd>
          </Fragment>
        ))}
        {!pending ? (
          <>
            <dt>Decided</dt>
            <dd>
              <Time value={a.decidedAt} /> {a.decidedBy ? <>by {a.decidedBy}</> : null}
            </dd>
            {a.reason ? (
              <>
                <dt>Reason</dt>
                <dd>{a.reason}</dd>
              </>
            ) : null}
          </>
        ) : null}
      </dl>
      {pending && changed && !held.loading ? (
        <div className="callout callout-warn" role="alert">
          <Icon name="warn" />
          <span>
            <b>It wasn’t approved: this email changed after you read it.</b> It’s shown below as it is now.
            Read it again before you decide.
          </span>
        </div>
      ) : pending && held.edited ? (
        <div className="callout callout-info">
          <Icon name="pencil" />
          <span>
            <b>Edited since {name} asked.</b> This is the draft as it is now, and what you’d approve.
          </span>
        </div>
      ) : null}
      {held.loading ? (
        <span className="sk sk-text" style={{ width: "80%" }} role="status" aria-label="Loading the email" />
      ) : m ? (
        <HeldMessage m={m} others={a.kind === "transactional" ? a.recipients.length - 1 : 0} />
      ) : (
        <p className="hint">
          {held.problem}{" "}
          {held.retry ? (
            <button className="btn btn-ghost btn-sm" type="button" onClick={held.retry}>
              Try again
            </button>
          ) : null}
        </p>
      )}
      {approve.isError && !changed ? <MutationError error={approve.error} what="It wasn’t approved" /> : null}
      {pending ? (
        <div className="cluster">
          <Gated allowed={admin} reason="You can’t approve sends" who={WHO}>
            <button
              className="btn btn-primary btn-sm"
              type="button"
              aria-disabled={approve.isPending || !held.seen}
              onClick={() => held.seen && !approve.isPending && approve.mutate(held.seen)}
              data-endpoint={`POST /v1/approvals/${a.id}/approve`}
            >
              <Icon name="check" />
              {approve.isPending ? "Approving…" : "Approve"}
            </button>
          </Gated>
          {a.kind === "draft" && a.mailboxId ? (
            <Link
              className="btn btn-secondary btn-sm"
              to="/mail/$mailboxId"
              params={{ mailboxId: a.mailboxId }}
            >
              <Icon name="pencil" />
              Edit in Mail
            </Link>
          ) : null}
          <Gated allowed={admin} reason="You can’t reject sends" who={WHO}>
            <button className="btn btn-danger-ghost btn-sm" type="button" onClick={onReject}>
              Reject
            </button>
          </Gated>
        </div>
      ) : (
        <span>
          <span
            className={`pill ${a.status === "approved" ? "pill-pass" : a.status === "rejected" ? "pill-neutral" : "pill-fail"}`}
          >
            <span className="dot" />
            {a.status === "approved" ? "Approved" : a.status === "rejected" ? "Rejected" : "Failed"}
          </span>
        </span>
      )}
    </article>
  )
}

/** What the person read, sent back with their yes: the API refuses if it isn't what would go now. */
type Seen = { draftVersion: number } | { fingerprint: string }

type Message = {
  from: string | null
  to: string[]
  cc: string[]
  bcc: string[]
  replyTo: string | null
  subject: string
  html: string | null
  text: string
  /** Still has its {{variables}}: a decided send's own copy, not what went out. */
  raw: boolean
  template: Asked["template"]
  headers: Asked["headers"]
  attachments: { name: string; type: string; size: number }[]
}

const person = (p: { name?: string | null; address: string }) =>
  p.name ? `${p.name} <${p.address}>` : p.address

const fromDraft = (d: HeldDraft): Message => ({
  from: d.from,
  to: d.to.map(person),
  cc: d.cc.map(person),
  bcc: d.bcc.map(person),
  replyTo: null,
  subject: d.subject,
  html: d.bodyHtml,
  text: d.bodyText,
  raw: false,
  template: null,
  headers: null,
  attachments: d.attachments.map((f) => ({ name: f.filename, type: f.mimeType, size: Number(f.size) })),
})

const fromAsked = (a: Approval, asked: Asked): Message => ({
  from: a.from,
  to: a.recipients,
  cc: [],
  bcc: [],
  replyTo: asked.replyTo,
  subject: asked.preview?.subject ?? a.subject,
  html: asked.preview?.html ?? asked.body,
  text: asked.preview?.text ?? "",
  raw: !asked.preview,
  template: asked.template,
  headers: asked.headers,
  attachments: asked.attachments.map((f) => ({
    name: f.filename,
    type: f.contentType,
    size: Number(f.size),
  })),
})

type Held = {
  loading: boolean
  message: Message | null
  /** Null until it's on screen: there is nothing to say yes to before that. */
  seen: Seen | null
  edited: boolean
  problem: string | null
  retry: (() => void) | null
}

/** The email a held send would put out: a draft from its mailbox, a direct send from the approval. */
function useHeld(a: Approval): Held {
  const isDraft = a.kind === "draft"
  const draft = useQuery({
    ...heldDraftQuery(a.mailboxId ?? "", a.draftId ?? ""),
    enabled: isDraft && !!a.mailboxId && !!a.draftId,
  })
  const direct = useQuery({ ...approvalQuery(a.id), enabled: !isDraft })
  const q = isDraft ? draft : direct
  const base = { loading: false, message: null, seen: null, edited: false, problem: null, retry: null }
  // Refetching after a refusal counts as loading: the old copy must not be approvable.
  if (q.isPending || (q.isFetching && a.status === "pending")) return { ...base, loading: true }
  if (q.isError) {
    if (isDraft && q.error instanceof ApiError && q.error.status === 404)
      return { ...base, problem: "The draft is gone: it was sent, cancelled or deleted." }
    return {
      ...base,
      problem: "The email didn’t load, so it can’t be approved from here yet.",
      retry: () => void q.refetch(),
    }
  }
  if (isDraft) {
    const d = draft.data
    if (!d) return { ...base, loading: true }
    return {
      ...base,
      message: fromDraft(d),
      seen: { draftVersion: Number(d.updatedAt) },
      edited: a.draftVersion !== null && d.updatedAt !== a.draftVersion,
    }
  }
  const asked = direct.data?.asked
  if (!asked) return { ...base, problem: "Its contents weren’t kept." }
  if (asked.problem) return { ...base, problem: `It can’t be sent as it stands: ${asked.problem}` }
  if (!asked.preview && !asked.body)
    return { ...base, problem: "It used a template; the sent copy is in Transactional." }
  return {
    ...base,
    message: fromAsked(a, asked),
    seen: asked.fingerprint ? { fingerprint: asked.fingerprint } : null,
  }
}

function Addresses({ label, list }: { label: string; list: string[] }) {
  if (!list.length) return null
  return (
    <>
      <dt>{label}</dt>
      <dd>
        <span className="mono">{list.join(", ")}</span>
      </dd>
    </>
  )
}

/** The whole email, never cut short: HTML in a sandboxed frame, with its plain-text part a click away. */
function HeldMessage({ m, others }: { m: Message; others: number }) {
  const [plain, setPlain] = useState(false)
  const text = m.text.trim()
  return (
    <div className="stack stack-8 approval-email">
      {m.html && text ? (
        // biome-ignore lint/a11y/useSemanticElements: the design's segmented control
        <div className="seg" role="group" aria-label="Show the email as">
          <button type="button" aria-pressed={!plain} onClick={() => setPlain(false)}>
            HTML
          </button>
          <button type="button" aria-pressed={plain} onClick={() => setPlain(true)}>
            Plain text
          </button>
        </div>
      ) : null}
      {m.html && !(plain && text) ? (
        <DeviceFrame
          html={m.html}
          subject={m.subject || "(no subject)"}
          from={m.from ?? ""}
          title={`Email: ${m.subject || "(no subject)"}`}
          height={320}
        />
      ) : text ? (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a long email scrolls, so the keyboard must reach it
        <section className="approval-preview" aria-label="The email’s text" tabIndex={0}>
          {m.text}
        </section>
      ) : (
        <p className="approval-preview muted">(empty email)</p>
      )}
      {m.attachments.length ? (
        <ul className="tx-attachments" aria-label="Attachments">
          {m.attachments.map((f, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: two attachments may share a name, and the list never reorders
            <li key={`${f.name}-${i}`}>
              <Icon name="paperclip" />
              <span className="mono">{f.name}</span>
              <span className="muted t-small">
                {f.type} · {fmtBytes(f.size)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {m.raw ? (
        <p className="hint">As it was asked for, before each recipient’s details were filled in.</p>
      ) : others > 0 ? (
        <p className="hint">
          This is {m.to[0]}’s copy.{" "}
          {others === 1 ? "The other recipient gets" : `The other ${fmtInt(others)} get`} the same email with
          their own details.
        </p>
      ) : null}
    </div>
  )
}

function RejectSheet({ a, asker, onClose }: { a: Approval; asker: string; onClose: () => void }) {
  const qc = useQueryClient()
  const [reason, setReason] = useState("")
  const reject = useMutation({
    mutationFn: () =>
      unwrap(
        api.POST("/v1/approvals/{id}/reject", {
          params: { path: { id: a.id } },
          body: reason.trim() ? { reason: reason.trim() } : {},
        }),
      ),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["approvals"] }),
        qc.invalidateQueries({ queryKey: ["agents"] }),
      ])
      toast({ title: "Rejected", sub: `${asker} sees the refusal on its next call.` })
      onClose()
    },
  })
  return (
    <Sheet
      title="Reject this send?"
      sub={`${asker} → ${a.recipients.join(", ")}`}
      onClose={onClose}
      odId="approval-reject"
      endpoint={`POST /v1/approvals/${a.id}/reject { reason }`}
      foot={
        <>
          <button className="btn btn-secondary" type="button" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn-danger"
            type="button"
            aria-disabled={reject.isPending || reason.length > 500}
            onClick={() => !reject.isPending && reason.length <= 500 && reject.mutate()}
          >
            {reject.isPending ? "Rejecting…" : "Reject send"}
          </button>
        </>
      }
    >
      <p>
        {a.kind === "draft" ? "The draft stays in its mailbox, unsent." : "Nothing is sent."} {asker} sees the
        refusal and your reason on its next call.
      </p>
      <div className={`field${reason.length > 500 ? " is-invalid" : ""}`}>
        <label className="label" htmlFor="rej-why">
          Reason <span className="opt">· the agent sees this</span>
        </label>
        <textarea
          className="textarea"
          id="rej-why"
          rows={3}
          value={reason}
          data-autofocus=""
          maxLength={600}
          onChange={(e) => setReason(e.target.value)}
          aria-describedby="rej-why-hint"
        />
        <span className={reason.length > 500 ? "field-error" : "hint"} id="rej-why-hint">
          {reason.length > 500
            ? `${reason.length - 500} characters over the 500 limit.`
            : "Optional, up to 500 characters."}
        </span>
      </div>
      {reject.isError ? <MutationError error={reject.error} what="It wasn’t rejected" /> : null}
    </Sheet>
  )
}
