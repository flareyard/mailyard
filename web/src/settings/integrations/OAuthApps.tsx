/**
 * Apps connected with OAuth (HAL-3462, live): the MCP clients people approved on the consent page. The API
 * lists every one to people who manage keys and each other person's own, which are also the ones each may
 * disconnect. Disconnecting ends the app's tokens and the key behind them at once.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { api, unwrap } from "../../api/client.ts"
import { BuiltPill, Empty, Time } from "../../ops/kit.tsx"
import { Sheet } from "../../ops/Overlay.tsx"
import { toast } from "../../ops/toast.tsx"
import { Icon } from "../../ui/icons.tsx"
import { Panel } from "../../ui/Panel.tsx"
import { ScopeTags } from "./common.tsx"
import { MutationError } from "./KeySheets.tsx"
import { type Integrations, integrationsQuery } from "./LinkedApps.tsx"
import { mailboxesQuery } from "./queries.ts"

type Grant = Integrations["oauth"]["grants"][number]

export function OAuthApps({ onDisconnect }: { onDisconnect: (id: string) => void }) {
  const q = useQuery(integrationsQuery)
  const boxes = useQuery(mailboxesQuery).data?.mailboxes ?? []
  const reach = (g: Grant) =>
    g.mailboxIds.length
      ? g.mailboxIds.map((id) => boxes.find((b) => b.id === id)?.address ?? id).join(", ")
      : g.scopes.includes("admin")
        ? "Every mailbox"
        : "No mailbox"
  return (
    <Panel
      id="oauth"
      title="Apps connected with OAuth"
      endpoint="GET /v1/integrations · DELETE /v1/integrations/oauth-grants/{id} (built, HAL-3462)"
      query={q}
      meta={<BuiltPill issue="HAL-3462" />}
      isEmpty={(d) => d.oauth.grants.length === 0}
      empty={
        <Empty icon="shield" title="No apps connected with OAuth">
          Add the MCP endpoint above to Claude or another MCP client. It sends you to Mailyard to choose what
          it may do, then shows here.
        </Empty>
      }
    >
      {(d) => (
        <div className="table-wrap rtable-wrap">
          <table className="rtable">
            <thead>
              <tr>
                <th>App</th>
                <th>Can do</th>
                <th>Mailboxes</th>
                <th>Last used</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {d.oauth.grants.map((g) => (
                <tr key={g.id}>
                  <td className="is-head">
                    <div className="cell-main">
                      <span style={{ fontWeight: 600, color: "var(--my-fg)" }}>{g.client.name}</span>
                      <span className="cell-sub">
                        {g.client.host ? <span className="mono">{g.client.host}</span> : "Address not given"}
                      </span>
                      <span className="cell-sub">
                        Approved by {g.grantedBy.name} <Time value={g.createdAt} />
                      </span>
                    </div>
                  </td>
                  <td data-label="Can do">
                    <ScopeTags scopes={g.scopes} />
                  </td>
                  <td data-label="Mailboxes" style={{ overflowWrap: "anywhere" }}>
                    {reach(g)}
                  </td>
                  <td data-label="Last used">
                    {g.lastUsedAt === null ? (
                      <span className="muted">Never</span>
                    ) : (
                      <Time value={g.lastUsedAt} />
                    )}
                  </td>
                  <td className="actions">
                    <button
                      className="btn btn-danger-ghost btn-sm"
                      type="button"
                      aria-label={`Disconnect ${g.client.name}`}
                      onClick={() => onDisconnect(g.id)}
                    >
                      Disconnect
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  )
}

export function DisconnectSheet({ grantId, onClose }: { grantId: string; onClose: () => void }) {
  const qc = useQueryClient()
  const q = useQuery(integrationsQuery)
  const grant = q.data?.oauth.grants.find((g) => g.id === grantId)
  const name = grant?.client.name ?? "this app"
  const go = useMutation({
    mutationFn: () =>
      unwrap(api.DELETE("/v1/integrations/oauth-grants/{id}", { params: { path: { id: grantId } } })),
    onSuccess: async () => {
      toast({ title: `Disconnected ${name}`, sub: "Its next call gets 401." })
      onClose()
      await Promise.all([
        qc.invalidateQueries({ queryKey: integrationsQuery.queryKey }),
        qc.invalidateQueries({ queryKey: ["api-keys"] }),
      ])
    },
  })
  return (
    <Sheet
      title={`Disconnect ${name}?`}
      sub="It loses access at once."
      onClose={onClose}
      odId="oauth-disconnect-sheet"
      endpoint={`DELETE /v1/integrations/oauth-grants/${grantId}`}
      foot={
        <>
          <button className="btn btn-secondary" type="button" onClick={onClose} data-autofocus="">
            Cancel
          </button>
          <button
            className="btn btn-danger"
            type="button"
            disabled={!grant || go.isPending}
            onClick={() => go.mutate()}
          >
            {go.isPending ? "Disconnecting…" : "Disconnect"}
          </button>
        </>
      }
    >
      {q.isSuccess && !grant ? (
        <div className="callout callout-info" role="status">
          <Icon name="info" />
          <span>This app isn’t connected any more.</span>
        </div>
      ) : (
        <ul className="consequences">
          <li>
            <Icon name="x-circle" />
            <span>Its tokens and the key behind them stop working now.</span>
          </li>
          <li className="ok">
            <Icon name="check-circle" />
            <span>What it drafted or sent stays, and it can ask to connect again.</span>
          </li>
        </ul>
      )}
      {go.isError ? <MutationError error={go.error} what="The app wasn’t disconnected" /> : null}
    </Sheet>
  )
}
