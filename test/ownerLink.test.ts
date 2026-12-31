import { env, exports } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import {
  missingSecrets,
  OWNER_LINK_MS,
  OWNER_SQL,
  type Owner,
  ownerLink,
  ownerLinkSql,
} from "../scripts/access.ts"
import { sha256 } from "../src/domain/crypto.ts"
import { json } from "./helpers.ts"

/** `bun run owner-link`: the owner's way back in when sign-in mail can't be sent or read. */
const ORIGIN = "https://mailyard.test"
const uid = () => crypto.randomUUID().replaceAll("-", "")

const addMember = async (role: string, removedAt: number | null = null) => {
  const id = `mem_${uid()}`
  const owner: Owner = { id, email: `${id}@acme.test`, name: "Ada" }
  await env.DB.prepare(
    "insert into members (id, email, name, role, created_at, removed_at) values (?, ?, ?, ?, ?, ?)",
  )
    .bind(id, owner.email, owner.name, role, 1, removedAt)
    .run()
  return owner
}

const mint = async (owner: Owner, now = Date.now()) => {
  const token = `tok-${uid()}`
  const statements = ownerLinkSql({
    owner,
    tokenHash: await sha256(token),
    linkId: `sil_${uid()}`,
    auditId: `aud_${uid()}`,
    now,
  })
  for (const sql of statements) await env.DB.prepare(sql).run()
  return ownerLink(`${ORIGIN}/`, token)
}

const open = (link: string) =>
  exports.default.fetch(
    new Request(link, { method: "POST", headers: { origin: ORIGIN }, redirect: "manual" }),
  )

const links = async (memberId: string) =>
  (await env.DB.prepare("select id from sign_in_links where member_id = ?").bind(memberId).all()).results

describe("bun run owner-link", () => {
  it("finds the owner and signs them in, once, without sending mail", async () => {
    await env.DB.prepare("update members set role = 'admin' where role = 'owner'").run()
    await addMember("admin")
    await addMember("owner", 5)
    const added = await addMember("owner")
    const owner = await env.DB.prepare(OWNER_SQL).first<Owner>()
    expect(owner).toEqual(added)

    const link = await mint(added)
    expect(link).toMatch(/^https:\/\/mailyard\.test\/v1\/session\/link\/[^/]+$/)
    const signedIn = await open(link)
    expect(signedIn.status).toBe(303)
    const cookie = signedIn.headers.get("set-cookie")?.split(";")[0] ?? ""
    const me = await json<{ user: { email: string }; role: string }>(
      await exports.default.fetch(new Request(`${ORIGIN}/v1/me`, { headers: { cookie } })),
    )
    expect(me).toMatchObject({ user: { email: added.email }, role: "owner" })

    expect((await open(link)).headers.get("set-cookie")).toBeNull()
    const audit = await env.DB.prepare("select actor, action from audit where target = ? and action = ?")
      .bind(added.id, "session.owner-link")
      .all()
    expect(audit.results).toEqual([{ actor: "command-line", action: "session.owner-link" }])
  })

  it("expires after 15 minutes", async () => {
    const owner = await addMember("owner")
    const link = await mint(owner, Date.now() - OWNER_LINK_MS - 1)
    expect((await open(link)).headers.get("set-cookie")).toBeNull()
  })

  it("makes nothing for someone removed or demoted meanwhile", async () => {
    for (const person of [await addMember("admin"), await addMember("owner", 5)]) {
      await mint(person)
      expect(await links(person.id)).toEqual([])
    }
  })

  it("keeps an id with a quote in it as text", async () => {
    const [sql] = ownerLinkSql({
      owner: { id: "x' or '1'='1", email: "", name: "" },
      tokenHash: "h",
      linkId: "l",
      auditId: "a",
      now: 1,
    })
    expect(sql).toContain("id = 'x'' or ''1''=''1'")
  })
})

describe("the deploy's signing secrets", () => {
  const wanted = ["UNSUBSCRIBE_KEY", "FILE_SIGNING_KEY"]

  it("generates only the ones that aren't set", () => {
    const listed = (names: Array<string>) => ({
      code: 0,
      out: JSON.stringify(names.map((name) => ({ name, type: "secret_text" }))),
      err: "",
    })
    expect(missingSecrets(listed([]), wanted)).toEqual(wanted)
    expect(missingSecrets(listed(["UNSUBSCRIBE_KEY", "OTHER"]), wanted)).toEqual(["FILE_SIGNING_KEY"])
    expect(missingSecrets(listed(wanted), wanted)).toEqual([])
  })

  it("stops when the list can't be read, instead of replacing keys in use", () => {
    expect(() => missingSecrets({ code: 1, out: "", err: "Authentication error" }, wanted)).toThrow(
      "Authentication error",
    )
    for (const out of ["", "not json", "{}", '[{"type":"x"}]'])
      expect(() => missingSecrets({ code: 0, out, err: "" }, wanted)).toThrow("Couldn't read")
  })
})
