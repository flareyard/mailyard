import { execFile } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { bucketExists, databaseId, refusal, tableCount, workerExists } from "../../scripts/existing.ts"

/** A first `bun run deploy` must not connect itself to a database or bucket that already holds data. */
const ran = (out: unknown, code = 0, err = "") => ({
  code,
  out: typeof out === "string" ? out : JSON.stringify(out),
  err,
})
const NO_WORKER = "This Worker does not exist on your account. [code: 10007]"
const NO_BUCKET = "The specified bucket does not exist. [code: 10006]"

describe("reading the account", () => {
  it("tells a missing Worker from one it couldn't read", () => {
    expect(workerExists(ran([]))).toBe(true)
    expect(workerExists(ran("", 1, NO_WORKER))).toBe(false)
    expect(() => workerExists(ran("", 1, "Authentication error [code: 10000]"))).toThrow(/Authentication/)
    expect(() => workerExists(ran("not json"))).toThrow(/wasn't JSON/)
  })

  it("matches a database by its whole name", () => {
    const list = [
      { name: "mailyard-old", uuid: "a" },
      { name: "mailyard", uuid: "b" },
    ]
    expect(databaseId(ran(list), "mailyard")).toBe("b")
    expect(databaseId(ran(list.slice(0, 1)), "mailyard")).toBeNull()
    expect(() => databaseId(ran("", 1, "fetch failed"), "mailyard")).toThrow(/fetch failed/)
  })

  it("never reads a missing count as an empty database", () => {
    expect(tableCount([{ n: 0 }])).toBe(0)
    expect(() => tableCount([])).toThrow(/Couldn't read/)
  })

  it("tells a missing bucket from one it couldn't read", () => {
    expect(bucketExists(ran({ object_count: "0" }))).toBe(true)
    expect(bucketExists(ran("", 1, NO_BUCKET))).toBe(false)
    expect(() => bucketExists(ran("", 1, "Authentication error [code: 10000]"))).toThrow(/Authentication/)
  })

  it("says why when R2 isn't switched on, not just which request failed", () => {
    const err =
      "✘ [ERROR] A request to the Cloudflare API (/accounts/x/r2/buckets/mailyard-store) failed.\n\n  Please enable R2 through the Cloudflare Dashboard. [code: 10042]\n"
    expect(() => bucketExists(ran("", 1, err))).toThrow(
      "Couldn't read the account's R2 bucket: Please enable R2 through the Cloudflare Dashboard. [code: 10042]",
    )
  })

  it("lets an empty database through, but not a bucket, whose contents it can't see", () => {
    const database = { name: "mailyard", id: "b", tables: 0 }
    expect(refusal({ database, bucket: null })).toBeNull()
    expect(refusal({ database, bucket: "mailyard-store" })).toContain('the R2 bucket "mailyard-store"')
  })
})

describe("bun run deploy", () => {
  const made: Array<string> = []
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true })
  })

  /** Runs the real script with a stand-in for `bunx wrangler`, which stops the deploy at the first change. */
  const deploy = async (account: Record<string, { out?: unknown; code?: number }>, ...args: string[]) => {
    const dir = mkdtempSync(path.join(tmpdir(), "mailyard-deploy-"))
    made.push(dir)
    const log = path.join(dir, "log")
    writeFileSync(log, "")
    writeFileSync(
      path.join(dir, "bunx"),
      `#!/usr/bin/env node
const { appendFileSync } = require("node:fs")
const args = process.argv.slice(3).join(" ")
appendFileSync(${JSON.stringify(log)}, args + "\\n")
const account = ${JSON.stringify(account)}
const hit = Object.entries(account).find(([start]) => args.startsWith(start))
if (!hit) { console.error("stand-in: stopped here"); process.exit(1) }
const { out = "", code = 0 } = hit[1]
;(code ? process.stderr : process.stdout).write(typeof out === "string" ? out : JSON.stringify(out))
process.exitCode = code
`,
    )
    // The web build isn't what's tested: only `bun run build` and `bun install` go through this one.
    writeFileSync(path.join(dir, "bun"), "#!/bin/sh\nexit 0\n")
    for (const name of ["bunx", "bun"]) chmodSync(path.join(dir, name), 0o755)
    const bun = process.env.npm_execpath?.endsWith("bun") ? process.env.npm_execpath : await which("bun")
    const result = await new Promise<{ code: number; text: string }>((done) =>
      execFile(
        bun,
        [path.join(import.meta.dirname, "../../scripts/deploy.ts"), ...args],
        { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } },
        (error, stdout, stderr) =>
          done({ code: error ? Number(error.code) : 0, text: `${stdout}\n${stderr}` }),
      ),
    )
    return { ...result, commands: readFileSync(log, "utf8").trim().split("\n") }
  }
  const which = (name: string) =>
    new Promise<string>((done) => execFile("which", [name], (_, out) => done(out.trim())))

  const fresh = {
    "deployments list": { out: NO_WORKER, code: 1 },
    "d1 list": { out: [] },
    "r2 bucket info": { out: NO_BUCKET, code: 1 },
  }
  const reachedQueues = (commands: ReadonlyArray<string>) =>
    commands.some((c) => c.startsWith("queues create"))

  it("stops before changing anything when a database by its name holds data", async () => {
    const r = await deploy({
      ...fresh,
      "d1 list": { out: [{ name: "mailyard", uuid: "9f-old" }] },
      "d1 execute": { out: [{ results: [{ n: 3 }] }] },
    })
    expect(r.code).toBe(1)
    expect(r.text).toContain('the D1 database "mailyard" (9f-old, 3 tables)')
    expect(r.text).toContain("--use-existing")
    expect(r.commands.map((c) => c.split(" ").slice(0, 2).join(" "))).toEqual([
      "deployments list",
      "d1 list",
      "d1 execute",
      "r2 bucket",
    ])
  })

  it("stops for a bucket Wrangler counts 0 objects in, and when it can't tell", async () => {
    const full = await deploy({ ...fresh, "r2 bucket info": { out: { object_count: "0" } } })
    expect(full.text).toContain('the R2 bucket "mailyard-store"')
    expect(reachedQueues(full.commands)).toBe(false)
    const unsure = await deploy({ ...fresh, "d1 list": { out: "Not logged in.", code: 1 } })
    expect(unsure.text).toContain("Not logged in.")
    expect(reachedQueues(unsure.commands)).toBe(false)
  })

  it("goes on in an empty account, over an existing Mailyard, and when told to", async () => {
    expect(reachedQueues((await deploy(fresh)).commands)).toBe(true)
    expect(reachedQueues((await deploy({ "deployments list": { out: [{}] } })).commands)).toBe(true)
    const told = await deploy({}, "--use-existing")
    expect(told.commands[0]).toMatch(/^queues create/)
  })
})
