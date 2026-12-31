/**
 * What `scripts/deploy.ts` decides and writes, apart from running Wrangler, so tests can run it against
 * a real D1 (`test/ownerLink.test.ts`).
 */

/** The same 15 minutes a mailed sign-in link gets (`SIGN_IN_LINK_MS` in src/domain/people.ts). */
export const OWNER_LINK_MS = 15 * 60_000

const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`

export type Owner = { readonly id: string; readonly email: string; readonly name: string }

/** The workspace's current owner: one person, since ownership moves by handing it on. */
export const OWNER_SQL =
  "select id, email, name from members where role = 'owner' and removed_at is null order by created_at limit 1"

/**
 * Stores a one-time sign-in link for the owner, as `POST /v1/session/link` would, without mailing it.
 * Only the token's hash is stored. The insert re-checks the owner, so a link is never made for someone
 * who has just been removed or demoted; the audit log says it was made from the command line.
 */
export const ownerLinkSql = (input: {
  readonly owner: Owner
  readonly tokenHash: string
  readonly linkId: string
  readonly auditId: string
  readonly now: number
}) => {
  const { owner, now } = input
  const isOwner = `from members where id = ${quoted(owner.id)} and role = 'owner' and removed_at is null`
  return [
    `insert into sign_in_links (id, member_id, token_hash, created_at, expires_at) select ${quoted(input.linkId)}, id, ${quoted(input.tokenHash)}, ${now}, ${now + OWNER_LINK_MS} ${isOwner}`,
    `insert into audit (id, actor, action, target, at) select ${quoted(input.auditId)}, 'command-line', 'session.owner-link', id, ${now} ${isOwner}`,
  ]
}

/** Where a sign-in link opens; `src/workers/signInLink.ts` answers it. */
export const ownerLink = (origin: string, token: string) =>
  `${origin.replace(/\/+$/, "")}/v1/session/link/${token}`

/**
 * The secrets still to generate, from `wrangler secret list --format json`. A failed or unreadable list
 * stops here: read as "none are set", it would replace keys in use, which breaks every link already
 * mailed and every value sealed with them.
 */
export const missingSecrets = (
  listed: { readonly code: number; readonly out: string; readonly err: string },
  wanted: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  if (listed.code !== 0)
    throw new Error(
      `Couldn't read which secrets are set: ${(listed.err || listed.out).trim().split("\n")[0]}`,
    )
  let rows: unknown
  try {
    rows = JSON.parse(listed.out)
  } catch {
    rows = null
  }
  if (!Array.isArray(rows) || !rows.every((r) => typeof (r as { name?: unknown } | null)?.name === "string"))
    throw new Error("Couldn't read which secrets are set: Wrangler's answer wasn't a list of names")
  const present = new Set((rows as Array<{ name: string }>).map((r) => r.name))
  return wanted.filter((name) => !present.has(name))
}
