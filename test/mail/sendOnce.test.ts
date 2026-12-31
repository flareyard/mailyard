import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test"
import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import type { Env } from "../../src/Bindings.ts"
import { MAILBOX_MIGRATIONS } from "../../src/mailbox/schema.ts"
import { MailboxStore } from "../../src/mailbox/store.ts"
import { SEND_UNCONFIRMED } from "../../src/mailbox/types.ts"
import worker from "../../src/workers/api.ts"
import { installDohFixture } from "../dns.ts"
import { ADMIN, call, json } from "../helpers.ts"

/** One press of Send is one email, whatever breaks after Email Service took it and however often the job runs. */
installDohFixture()

/** The mailbox schema version that checks on handed-over drafts. */
const HANDOFF_VERSION =
  MAILBOX_MIGRATIONS.findIndex((m) => m.statements.some((sql) => sql.includes("status = 'due'"))) + 1

const uid = () => crypto.randomUUID().slice(0, 8)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const stubOf = (id: string) => env.MAILBOX.get(env.MAILBOX.idFromName(id))

const setup = async () => {
  const domain = `once-${uid()}.test`
  await call("/v1/domains", { method: "POST", key: ADMIN, json: { name: domain } })
  const box = await json<{ id: string; address: string }>(
    await call("/v1/mailboxes", {
      method: "POST",
      key: ADMIN,
      json: { address: `sam@${domain}`, kind: "user", displayName: "Sam" },
    }),
  )
  return box
}

/** A draft the alarm has handed over: status `due`. */
const dueDraft = async (mailboxId: string, attachments: ReadonlyArray<unknown> = []) => {
  const draft = await json<{ id: string }>(
    await call(`/v1/mailboxes/${mailboxId}/drafts`, {
      method: "POST",
      key: ADMIN,
      json: { to: [{ address: "ada@example.org" }], subject: "Once", bodyText: "One copy", attachments },
    }),
  )
  await press(mailboxId, draft.id)
  return draft.id
}
const press = async (mailboxId: string, draftId: string) => {
  const res = await call(`/v1/mailboxes/${mailboxId}/drafts/${draftId}/send`, {
    method: "POST",
    key: ADMIN,
    json: { undoSeconds: 0 },
  })
  expect(res.status).toBe(200)
  const deadline = Date.now() + 10_000
  while ((await stubOf(mailboxId).draft(draftId))?.status !== "due") {
    if (Date.now() > deadline) throw new Error("never due")
    await sleep(25)
  }
}

const run = async (mailboxId: string, draftId: string, bindings: Env = env) => {
  const batch = createMessageBatch("mailyard-mailbox-send", [
    { id: uid(), timestamp: new Date(), attempts: 1, body: { mailboxId, draftId, origin: null } },
  ])
  const ctx = createExecutionContext()
  await worker.queue(batch, bindings)
  return getQueueResult(batch, ctx)
}

/** Bindings whose mailbox fails the named calls, so a job breaks right after the email went out. */
const breaking = (...methods: ReadonlyArray<string>): Env => ({
  ...env,
  MAILBOX: {
    idFromName: (name: string) => env.MAILBOX.idFromName(name),
    get: (id: DurableObjectId) => {
      const stub = env.MAILBOX.get(id)
      return new Proxy(stub, {
        get: (target, key) =>
          methods.includes(String(key))
            ? () => Promise.reject(new Error("the mailbox is unreachable"))
            : (...args: Array<unknown>) =>
                (target as unknown as Record<string, (...a: Array<unknown>) => unknown>)[String(key)]?.(
                  ...args,
                ),
      })
    },
  } as unknown as Env["MAILBOX"],
})

const sends = async (mailboxId: string) =>
  (
    await env.DB.prepare(
      "select id, status, idempotency_key as key, mailbox_message_id as copy from messages_out where mailbox_id = ?",
    )
      .bind(mailboxId)
      .all<{ id: string; status: string; key: string; copy: string }>()
  ).results

const sentFolder = async (mailboxId: string) =>
  (await stubOf(mailboxId).threads({ folder: "sent" })).threads.length

describe("a mailbox send happens once", () => {
  it.each(["deliver", "deleteDraft"])(
    "a retry after %s broke files the copy without sending again",
    async (step) => {
      const box = await setup()
      const id = await dueDraft(box.id)
      expect((await run(box.id, id, breaking(step))).retryMessages).toHaveLength(1)
      expect((await run(box.id, id)).explicitAcks).toHaveLength(1)
      const rows = await sends(box.id)
      expect(rows).toHaveLength(1)
      expect(rows[0]?.status).toBe("sent")
      expect(await sentFolder(box.id)).toBe(1)
      expect((await stubOf(box.id).message(rows[0]?.copy ?? ""))?.folder).toBe("sent")
      expect(await stubOf(box.id).draft(id)).toBeNull()
    },
  )

  it("the retry still finds an uploaded attachment", async () => {
    const box = await setup()
    const upload = await json(
      await call(`/v1/mailboxes/${box.id}/uploads?filename=a.txt`, {
        method: "POST",
        key: ADMIN,
        headers: { "content-type": "text/plain" },
        body: "hello",
      }),
    )
    const id = await dueDraft(box.id, [upload])
    await run(box.id, id, breaking("deliver"))
    await run(box.id, id)
    const rows = await sends(box.id)
    expect(rows).toHaveLength(1)
    expect((await stubOf(box.id).message(rows[0]?.copy ?? ""))?.attachments[0]?.filename).toBe("a.txt")
    expect(await env.STORE.get(String(upload.key))).toBeNull()
  })

  it("two deliveries of the same job at once send one email", async () => {
    const box = await setup()
    const id = await dueDraft(box.id)
    await Promise.all([run(box.id, id), run(box.id, id)])
    await run(box.id, id)
    expect(await sends(box.id)).toHaveLength(1)
    expect(await sentFolder(box.id)).toBe(1)
  })

  it("a send that broke halfway goes back to the person instead of being repeated", async () => {
    const box = await setup()
    const id = await dueDraft(box.id)
    const draft = await stubOf(box.id).draft(id)
    const key = `draft:${id}:${draft?.sendAt}`
    const insert = (at: number) =>
      env.DB.prepare(
        "insert or replace into messages_out (id, stream, mailbox_id, recipient, sender, subject, status, idempotency_key, created_at) values (?, 'mailbox', ?, 'ada@example.org', ?, 'Once', 'queued', ?, ?)",
      )
        .bind(`out-${id}`, box.id, box.address, key, at)
        .run()
    // Another run may still be on it: wait.
    await insert(Date.now())
    expect((await run(box.id, id)).retryMessages).toHaveLength(1)
    expect((await stubOf(box.id).draft(id))?.status).toBe("due")
    // Long past any attempt: nobody can say whether it went.
    await insert(Date.now() - 10 * 60_000)
    expect((await run(box.id, id)).explicitAcks).toHaveLength(1)
    expect(await stubOf(box.id).draft(id)).toMatchObject({ status: "draft", lastError: SEND_UNCONFIRMED })
    expect((await sends(box.id)).map((r) => r.status)).toEqual(["failed"])
    // Sending it again is the person's choice, and a new send.
    await press(box.id, id)
    await run(box.id, id)
    expect((await sends(box.id)).map((r) => r.status).sort()).toEqual(["failed", "sent"])
  })

  it("a broken database is retried, not reported as a failed send", async () => {
    const box = await setup()
    const id = await dueDraft(box.id)
    const down = {
      ...env,
      STORE: new Proxy(env.STORE, {
        get: (target, key) =>
          key === "put"
            ? () => Promise.reject(new Error("storage is down"))
            : (...args: Array<unknown>) =>
                (target as unknown as Record<string, (...a: Array<unknown>) => unknown>)[String(key)]?.(
                  ...args,
                ),
      }),
    } as unknown as Env
    expect((await run(box.id, id, down)).retryMessages).toHaveLength(1)
    expect((await stubOf(box.id).draft(id))?.status).toBe("due")
    await run(box.id, id)
    expect((await sends(box.id)).map((r) => r.status)).toEqual(["sent"])
  })
})

describe("a draft whose job was lost", () => {
  /** A store over the object's own SQLite with a clock the test moves. */
  const withClock = async (run: (store: MailboxStore, clock: { now: number }) => void) => {
    const stub = stubOf(`clock-${uid()}`)
    await stub.count()
    await runInDurableObject(stub, (_instance, state) => {
      const clock = { now: 1_800_000_000_000 }
      const store = new MailboxStore(
        state.storage.sql,
        (fn) => state.storage.transactionSync(fn),
        () => clock.now,
      )
      run(store, clock)
    })
  }
  const MIN = 60_000

  it("is handed over again as the same send, then given back when nothing ever confirms it", () =>
    withClock((store, clock) => {
      const { draft } = store.saveDraft({ to: [{ name: null, address: "x@example.org" }], subject: "Lost" })
      const sendAt = clock.now + 1000
      store.scheduleDraft(draft.id, sendAt)
      clock.now = sendAt
      expect(store.runDue().dueDrafts).toEqual([draft.id])
      expect(store.runDue().dueDrafts).toEqual([])
      clock.now += 31 * MIN
      expect(store.nextDue()).toBeLessThanOrEqual(clock.now)
      expect(store.runDue().dueDrafts).toEqual([draft.id])
      expect(store.draft(draft.id)).toMatchObject({ status: "due", sendAt })
      clock.now += 7 * 60 * MIN
      expect(store.runDue().dueDrafts).toEqual([])
      expect(store.draft(draft.id)).toMatchObject({ status: "draft", lastError: SEND_UNCONFIRMED })
      expect(store.nextDue()).toBeNull()
    }))

  it("keeps the send's identity when the queue refused it, and stops checking once it is gone", () =>
    withClock((store, clock) => {
      const { draft } = store.saveDraft({ to: [{ name: null, address: "x@example.org" }], subject: "Busy" })
      const sendAt = clock.now + 1000
      store.scheduleDraft(draft.id, sendAt)
      clock.now = sendAt
      store.runDue()
      store.requeueDraft(draft.id, clock.now + MIN)
      expect(store.draft(draft.id)).toMatchObject({ status: "scheduled", sendAt })
      clock.now += MIN
      expect(store.runDue().dueDrafts).toEqual([draft.id])
      store.deleteDraft(draft.id)
      expect(store.nextDue()).toBeNull()
    }))

  it("Send never misses its own time, however long the mailbox took to answer", () =>
    withClock((store, clock) => {
      const { draft } = store.saveDraft({ to: [{ name: null, address: "x@example.org" }], subject: "Now" })
      // A time worked out before a slow wake-up is refused; a wait is counted from when the mailbox hears it.
      expect(() => store.scheduleDraft(draft.id, clock.now - 1)).toThrow("in the future")
      expect(store.scheduleDraft(draft.id, { inMs: 0 }).draft).toMatchObject({
        status: "scheduled",
        sendAt: clock.now,
      })
      expect(store.runDue().dueDrafts).toEqual([draft.id])
    }))

  it("a late duplicate job can't take a draft its author sent again off the schedule", () =>
    withClock((store, clock) => {
      const { draft } = store.saveDraft({ to: [{ name: null, address: "x@example.org" }], subject: "Again" })
      store.scheduleDraft(draft.id, clock.now + 1000)
      expect(store.failDraft(draft.id, "too late").events).toEqual([])
      expect(store.draft(draft.id)).toMatchObject({ status: "scheduled", lastError: null })
      expect(store.nextDue()).toBe(clock.now + 1000)
    }))

  it("gives back a draft already stuck in sending when the mailbox updates, without sending it", async () => {
    const stub = stubOf(`stuck-${uid()}`)
    await stub.count()
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql
      const store = new MailboxStore(sql, (fn) => state.storage.transactionSync(fn))
      const { draft } = store.saveDraft({ to: [{ name: null, address: "x@example.org" }], subject: "Stuck" })
      sql.exec("UPDATE drafts SET status = 'due', send_at = 1 WHERE id = ?", draft.id)
      sql.exec("UPDATE _schema SET version = ?", HANDOFF_VERSION - 1)
      store.migrate()
      expect(store.draft(draft.id)).toMatchObject({
        status: "draft",
        sendAt: null,
        lastError: SEND_UNCONFIRMED,
      })
      expect(store.nextDue()).toBeNull()
    })
  })
})
