/**
 * What `bun run deploy` checks before it changes anything (`test/deploy/existing.test.ts`). Wrangler attaches
 * the Worker to a database and a bucket by name, so a first deploy into an account that already holds
 * either one would take over whatever is in it.
 */

export type Ran = { readonly code: number; readonly out: string; readonly err: string }

/** Why Wrangler failed. Cloudflare's reason ends in "[code: …]", below a line that only names the request. */
const reason = (ran: Ran) => {
  const lines = `${ran.err}\n${ran.out}`
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
  return lines.find((line) => /\[code: \d+\]/.test(line)) ?? lines[0] ?? "no output"
}

const parsed = (ran: Ran, what: string): unknown => {
  if (ran.code !== 0) throw new Error(`Couldn't read ${what}: ${reason(ran)}`)
  try {
    return JSON.parse(ran.out)
  } catch {
    throw new Error(`Couldn't read ${what}: Wrangler's answer wasn't JSON`)
  }
}

/** Whether the Worker is in the account, from `wrangler deployments list --json`. Unsure is an error. */
export const workerExists = (ran: Ran): boolean => {
  // 10007: this Worker does not exist on your account.
  if (ran.code !== 0 && /\b10007\b/.test(`${ran.err}\n${ran.out}`)) return false
  parsed(ran, "whether Mailyard is already deployed")
  return true
}

/** The database's id when the account has one by this name, from `wrangler d1 list --json`. */
export const databaseId = (ran: Ran, name: string): string | null => {
  const rows = parsed(ran, "the account's D1 databases")
  if (!Array.isArray(rows)) throw new Error("Couldn't read the account's D1 databases: not a list")
  const hit = (rows as Array<{ name?: unknown; uuid?: unknown }>).find((row) => row?.name === name)
  return hit ? String(hit.uuid) : null
}

/** Tables a person or an app made: not SQLite's own, nor D1's `_cf_*`. */
export const TABLES_SQL =
  "select count(*) as n from sqlite_master where type = 'table' and name not like 'sqlite\\_%' escape '\\' and name not like '\\_cf\\_%' escape '\\'"

/** TABLES_SQL's answer. Anything but a count is an error: it must not read as an empty database. */
export const tableCount = (rows: ReadonlyArray<Record<string, unknown>>): number => {
  const n = rows[0]?.n
  if (typeof n !== "number") throw new Error("Couldn't read what the D1 database holds")
  return n
}

/**
 * Whether the account has the bucket, from `wrangler r2 bucket info --json`. Its object count isn't used:
 * it comes from analytics, and Wrangler prints 0 when there is no recent data, so 0 doesn't mean empty.
 */
export const bucketExists = (ran: Ran): boolean => {
  // 10006: the specified bucket does not exist.
  if (ran.code !== 0 && /\b10006\b|bucket does not exist/i.test(`${ran.err}\n${ran.out}`)) return false
  parsed(ran, "the account's R2 bucket")
  return true
}

export type Found = {
  readonly database: { readonly name: string; readonly id: string; readonly tables: number } | null
  /** The bucket's name when it exists. */
  readonly bucket: string | null
}

/** Why a first deploy stops, or null when nothing would be taken over. An empty database is fine. */
export const refusal = (found: Found): string | null => {
  const there = [
    ...(found.database && found.database.tables > 0
      ? [`the D1 database "${found.database.name}" (${found.database.id}, ${found.database.tables} tables)`]
      : []),
    ...(found.bucket ? [`the R2 bucket "${found.bucket}"`] : []),
  ]
  if (there.length === 0) return null
  return [
    `Mailyard isn't deployed in this account, but it already has ${there.join(" and ")}.`,
    "Deploying would connect the new Mailyard to what they hold. Nothing was changed.",
    "",
    "To use them on purpose, or to finish a first deploy that failed: bun run deploy --use-existing",
    "To start empty: export what you want to keep, remove them, then run bun run deploy again.",
  ].join("\n")
}
