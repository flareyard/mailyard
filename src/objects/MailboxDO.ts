import { DurableObject } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import type { Env } from "../Bindings.ts"
import { type Standing, stillReads } from "../mail/standing.ts"
import { MailboxStore } from "../mailbox/store.ts"
import type {
  DraftInput,
  FilingOptions,
  Folder,
  InboundDelivery,
  MailboxEvent,
  MessagePatch,
  MessageSummary,
  ThreadFilter,
} from "../mailbox/types.ts"
import type { Rule } from "../rules/engine.ts"
import { runtimeFor } from "../workers/inbound.ts"

export type { InboundDelivery } from "../mailbox/types.ts"
export { BODY_TEXT_LIMIT } from "../mailbox/types.ts"

/** WebSockets accepted on `/live` carry this tag. */
const LIVE = "live"

/**
 * How long a client's access is taken as read. Past it, the next thing to send asks first, so nothing
 * reaches someone more than this long after they sign out, lose their key or leave the mailbox. An
 * idle socket is sent nothing, so it costs nothing.
 */
const STANDING_MS = 15_000

/** What each live socket carries through hibernation. */
interface LiveClient {
  readonly who: (Standing & { readonly mailboxId: string }) | null
  readonly checkedAt: number
}

/** How long a due draft waits before another try when the send queue refused it. */
const REQUEUE_MS = 30_000

/** Drops the events a store call produced, once they've been broadcast. */
const withoutEvents = <T extends { readonly events: ReadonlyArray<MailboxEvent> }>({
  events: _,
  ...rest
}: T) => rest as Omit<T, "events">

/**
 * One mailbox: a single writer over its own SQLite (src/mailbox/store.ts). This class is the shell:
 * RPC methods delegate to the store, every change is pushed to open clients over hibernating
 * WebSockets, and the Durable Object alarm follows the store's schedule (snoozes, scheduled sends).
 */
/** What a long-poll for new mail answers (HAL-3461). */
export interface MailWait {
  /** The seq to wait from next time. */
  readonly cursor: number
  /** Mail that arrived after the cursor asked from, oldest first; never the mailbox's own sent copies. */
  readonly messages: ReadonlyArray<MessageSummary>
  /** The cursor was older than the kept log: refetch the folder, then wait from `cursor`. */
  readonly reset: boolean
  /** Nothing arrived before the timeout. */
  readonly timedOut: boolean
}

export class MailboxDO extends DurableObject<Env> {
  private readonly store: MailboxStore
  /** Long-polls waiting for mail, answered from broadcast (HAL-3461). Held in memory: a wait keeps the object awake. */
  private readonly waiters = new Set<{
    readonly since: number
    readonly resolve: (answer: MailWait) => void
  }>()

  /** Sends waiting on an access check, kept in order; null when there are none. */
  private sending: Promise<void> | null = null

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.store = new MailboxStore(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn))
    ctx.blockConcurrencyWhile(async () => this.store.migrate())
    // Heartbeats are answered by the runtime, so an idle connection never wakes the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))
  }

  // ---------------------------------------------------------------------------------------------
  // Live updates
  // ---------------------------------------------------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname !== "/live") return new Response("Not found", { status: 404 })
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 })
    }
    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket]
    this.ctx.acceptWebSocket(server, [LIVE])
    const standing = request.headers.get("x-mailyard-standing")
    server.serializeAttachment({
      who: standing ? (JSON.parse(standing) as LiveClient["who"]) : null,
      checkedAt: Date.now(),
    } satisfies LiveClient)
    server.send(
      JSON.stringify({
        type: "hello",
        schemaVersion: this.store.schemaVersion(),
        seq: this.store.latestSeq(),
        counts: this.store.folderCounts(),
        labels: this.store.labels(),
      }),
    )
    // `?since=<seq>`: catch up on what was missed while away (HAL-3397).
    const since = url.searchParams.get("since")
    if (since !== null) this.replay(server, Number(since))
    const protocol = request.headers.get("x-mailyard-protocol")
    return new Response(null, {
      status: 101,
      webSocket: client,
      ...(protocol ? { headers: { "sec-websocket-protocol": protocol } } : {}),
    })
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    let request: { type?: unknown } | null = null
    try {
      request = typeof message === "string" ? (JSON.parse(message) as { type?: unknown }) : null
    } catch {
      request = null
    }
    if (request?.type === "counts") {
      await this.toClients([ws], (client) =>
        client.send(JSON.stringify({ type: "counts", counts: this.store.folderCounts() })),
      )
      return
    }
    if (request?.type === "resume") {
      const since = Number((request as { since?: unknown }).since)
      await this.toClients([ws], (client) => this.replay(client, since))
      return
    }
    ws.send(
      JSON.stringify({
        type: "error",
        message: 'Send "ping", {"type":"counts"} or {"type":"resume","since":<seq>}',
      }),
    )
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string) {
    // 1005, 1006 and 1015 say how a socket ended; they can't be sent, and trying throws.
    const sendable = code === 1000 || (code >= 1001 && code <= 1014 && code !== 1005 && code !== 1006)
    ws.close(sendable || code >= 3000 ? code : 1000, reason)
  }

  /**
   * Runs `send` for each client that may still read this mailbox. Those checked lately get it at once.
   * Otherwise it waits for the check, and everything after it waits behind it, so frames stay in order.
   */
  private async toClients(sockets: ReadonlyArray<WebSocket>, send: (ws: WebSocket) => void) {
    const deliver = (ws: WebSocket) => {
      try {
        send(ws)
      } catch {
        // A socket closing as we send is fine: the close handler tidies up.
      }
    }
    const stale = (ws: WebSocket) => {
      const client = ws.deserializeAttachment() as LiveClient | null
      return !client?.who || Date.now() - client.checkedAt >= STANDING_MS
    }
    if (this.sending === null && !sockets.some(stale)) {
      for (const ws of sockets) deliver(ws)
      return
    }
    const turn = (this.sending ?? Promise.resolve()).then(async () => {
      const allowed = await Promise.all(sockets.map(async (ws) => !stale(ws) || (await this.recheck(ws))))
      sockets.forEach((ws, i) => {
        if (allowed[i]) deliver(ws)
      })
    })
    this.sending = turn
    await turn
    if (this.sending === turn) this.sending = null
  }

  /** Asks whether a client may still read this mailbox, and closes its socket when not. */
  private async recheck(ws: WebSocket): Promise<boolean> {
    const client = ws.deserializeAttachment() as LiveClient | null
    const who = client?.who
    const answer = who
      ? await runtimeFor(this.env)
          .runPromise(Effect.result(stillReads(who, who.mailboxId)))
          .then(
            (r) => (r._tag === "Success" ? r.success : null),
            () => null,
          )
      : false
    if (answer === true) {
      ws.serializeAttachment({ who: who ?? null, checkedAt: Date.now() } satisfies LiveClient)
      return true
    }
    try {
      // 1008: access ended, don't come back. 1013: nobody could say; the client reconnects and catches up.
      if (answer === false) ws.close(1008, "Your access to this mailbox has ended.")
      else ws.close(1013, "Could not check access. Try again.")
    } catch {
      // Already closed.
    }
    return false
  }

  /** How many clients are connected through the hibernation API. */
  liveConnections(): number {
    return this.ctx.getWebSockets(LIVE).length
  }

  /** Sends what came after `since`, each with its seq, or `reset` when that's no longer kept. */
  private replay(ws: WebSocket, since: number) {
    if (!Number.isFinite(since) || since < 0) {
      ws.send(JSON.stringify({ type: "error", message: "since is a seq from an earlier frame." }))
      return
    }
    const missed = this.store.eventsSince(since)
    if (missed === null) {
      ws.send(
        JSON.stringify({ type: "reset", seq: this.store.latestSeq(), counts: this.store.folderCounts() }),
      )
      return
    }
    for (const m of missed) ws.send(m.frame)
    ws.send(JSON.stringify({ type: "resumed", since, seq: this.store.latestSeq(), replayed: missed.length }))
  }

  /** Incoming mail logged after `since`: the frames' new messages, minus sent copies and drafts. */
  private incomingSince(since: number): MailWait {
    const frames = this.store.eventsSince(since)
    const cursor = this.store.latestSeq()
    if (frames === null) return { cursor, messages: [], reset: true, timedOut: false }
    const messages: Array<MessageSummary> = []
    for (const { frame } of frames) {
      const event = JSON.parse(frame) as { type?: string; message?: MessageSummary }
      if (event.type === "message.added" && event.message && event.message.folder !== "sent")
        messages.push(event.message)
    }
    return { cursor, messages, reset: false, timedOut: false }
  }

  /**
   * `GET /v1/mailboxes/{id}/wait` (HAL-3461): answers as soon as mail newer than `since` is in the
   * mailbox (at once if it already is), else at the timeout. Without `since` it waits from now.
   */
  async waitForMail(since: number | null, timeoutMs: number): Promise<MailWait> {
    const from = since ?? this.store.latestSeq()
    const now = this.incomingSince(from)
    if (now.reset || now.messages.length > 0) return now
    return await new Promise<MailWait>((resolve) => {
      const waiter = { since: from, resolve }
      this.waiters.add(waiter)
      setTimeout(
        () => {
          if (this.waiters.delete(waiter))
            resolve({ cursor: this.store.latestSeq(), messages: [], reset: false, timedOut: true })
        },
        Math.min(Math.max(timeoutMs, 0), 50_000),
      )
    })
  }

  /** How many long-polls are waiting (for tests). */
  waitingForMail(): number {
    return this.waiters.size
  }

  private broadcast(events: ReadonlyArray<MailboxEvent>) {
    if (events.length === 0) return
    const sockets = this.ctx.getWebSockets(LIVE)
    // Numbered and kept first, so a client that was away can ask for exactly what it missed.
    const logged = this.store.logEvents(events.map((e) => JSON.stringify(e)))
    // Mail arriving answers the long-polls waiting for it.
    if (this.waiters.size > 0 && events.some((e) => e.type === "message.added")) {
      for (const waiter of [...this.waiters]) {
        const answer = this.incomingSince(waiter.since)
        if (answer.reset || answer.messages.length > 0) {
          this.waiters.delete(waiter)
          waiter.resolve(answer)
        }
      }
    }
    if (sockets.length === 0) return
    this.ctx.waitUntil(
      this.toClients(sockets, (ws) => {
        for (const { frame } of logged) ws.send(frame)
      }),
    )
  }

  // ---------------------------------------------------------------------------------------------
  // Alarm: snoozes and scheduled sends
  // ---------------------------------------------------------------------------------------------

  private async syncAlarm() {
    const next = this.store.nextDue()
    const current = await this.ctx.storage.getAlarm()
    if (next === null) {
      if (current !== null) await this.ctx.storage.deleteAlarm()
      return
    }
    if (current !== next) await this.ctx.storage.setAlarm(next)
  }

  override async alarm() {
    const result = this.store.runDue()
    this.broadcast(result.events)
    // Hand due drafts to the sender. One that can't be handed over goes back on the schedule, so a
    // queue hiccup delays a scheduled send instead of losing it.
    const mailboxId = this.store.getMeta("mailboxId")
    const origin = this.store.getMeta("origin")
    for (const draftId of result.dueDrafts) {
      if (!mailboxId) {
        // Only drafts scheduled through the API carry the mailbox id; a due draft without one stays due.
        console.error(`mailbox: draft ${draftId} is due but this mailbox's id is unknown; it stays due`)
        continue
      }
      try {
        await this.env.MAILBOX_SEND_QUEUE.send({ mailboxId, draftId, origin })
      } catch (error) {
        console.error(`mailbox: could not queue draft ${draftId}, retrying in ${REQUEUE_MS / 1000}s`, error)
        this.store.requeueDraft(draftId, Date.now() + REQUEUE_MS)
      }
    }
    await this.syncAlarm()
  }

  /** Every mutation goes through here: broadcast what changed, then follow the schedule. */
  private async apply<T extends { readonly events: ReadonlyArray<MailboxEvent> }>(result: T) {
    this.broadcast(result.events)
    await this.syncAlarm()
    return withoutEvents(result)
  }

  /** When the alarm is set for, as the runtime reports it. */
  async alarmAt(): Promise<number | null> {
    return await this.ctx.storage.getAlarm()
  }

  // ---------------------------------------------------------------------------------------------
  // RPC
  // ---------------------------------------------------------------------------------------------

  schemaVersion() {
    return this.store.schemaVersion()
  }

  /**
   * Deletes everything this mailbox stores and closes its live connections. The next call starts an
   * empty mailbox at the current schema. Callers check an export exists first.
   */
  async erase() {
    for (const ws of this.ctx.getWebSockets(LIVE)) ws.close(1001, "Mailbox removed")
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
    this.store.migrate()
  }

  /**
   * Erases the mailbox unless it holds mail stored after `through`, in one step, so a message arriving
   * while someone removes the mailbox is kept. Says whether it erased.
   */
  async eraseStoredBy(through: number): Promise<boolean> {
    if (this.store.storedAfter(through)) return false
    await this.erase()
    return true
  }

  /** Files one message. Idempotent on `delivery.id`: a retried delivery reports `stored: false`. */
  async deliver(delivery: InboundDelivery, filing?: Folder | FilingOptions) {
    return await this.apply(this.store.deliver(delivery, filing))
  }

  message(id: string) {
    return this.store.message(id)
  }

  messages(options: { readonly limit?: number; readonly cursor?: string | null } = {}) {
    return this.store.messages(options)
  }

  count() {
    return this.store.count()
  }

  storage() {
    return this.store.storage()
  }

  threads(filter: ThreadFilter = {}) {
    return this.store.threads(filter)
  }

  thread(id: string) {
    return this.store.thread(id)
  }

  folderCounts() {
    return this.store.folderCounts()
  }

  views(assignee: string | null) {
    return this.store.views(assignee)
  }

  attention(input: { readonly olderThan: number; readonly until: number; readonly assignee: string | null }) {
    return this.store.attention(input)
  }

  /** Sends a frame that didn't come from the store (an import's progress) to every live client. */
  notify(event: MailboxEvent) {
    this.broadcast([event])
  }

  correspondents(q: string, limit?: number) {
    return this.store.correspondents(q, limit)
  }

  responseTimes(input: { readonly from: number; readonly to: number }) {
    return this.store.responseTimes(input)
  }

  search(query: string, options: { readonly limit?: number; readonly sort?: "recent" | "relevance" } = {}) {
    return this.store.search(query, options)
  }

  async addNote(threadId: string, author: string, body: string) {
    return await this.apply(this.store.addNote(threadId, author, body))
  }

  async deleteNote(noteId: string, by: string, anyone: boolean) {
    return await this.apply(this.store.deleteNote(noteId, by, anyone))
  }

  smartFolders() {
    return this.store.smartFolders()
  }

  async saveSmartFolder(input: { readonly id?: string; readonly name: string; readonly q: string }) {
    return this.store.saveSmartFolder(input)
  }

  async deleteSmartFolder(id: string) {
    return this.store.deleteSmartFolder(id)
  }

  async updateMessages(ids: ReadonlyArray<string>, patch: MessagePatch) {
    return await this.apply(this.store.updateMessages(ids, patch))
  }

  async updateThreads(threadIds: ReadonlyArray<string>, patch: MessagePatch) {
    return await this.apply(this.store.updateThreads(threadIds, patch))
  }

  async purge(ids: ReadonlyArray<string>) {
    return await this.apply(this.store.purge(ids))
  }

  async emptyFolder(folder: "trash" | "spam") {
    return await this.apply(this.store.emptyFolder(folder))
  }

  labels() {
    return this.store.labels()
  }

  async createLabel(input: { readonly name: string; readonly color?: string | null }) {
    return await this.apply(this.store.createLabel(input))
  }

  async updateLabel(id: string, input: { readonly name?: string; readonly color?: string | null }) {
    return await this.apply(this.store.updateLabel(id, input))
  }

  async deleteLabel(id: string) {
    return await this.apply(this.store.deleteLabel(id))
  }

  async snooze(threadId: string, until: number) {
    return await this.apply(this.store.snooze(threadId, until))
  }

  async unsnooze(threadId: string) {
    return await this.apply(this.store.unsnooze(threadId))
  }

  drafts(options: { readonly status?: "draft" | "scheduled" | "due"; readonly limit?: number } = {}) {
    return this.store.drafts(options)
  }

  draft(id: string) {
    return this.store.draft(id)
  }

  draftsAfter(after: string | null, limit: number) {
    return this.store.draftsAfter(after, limit)
  }

  draftCount() {
    return this.store.draftCount()
  }

  async restoreDraft(id: string, input: DraftInput, sourceMessageId: string | null) {
    return await this.apply(this.store.restoreDraft(id, input, sourceMessageId))
  }

  async saveDraft(input: DraftInput) {
    return await this.apply(this.store.saveDraft(input))
  }

  /**
   * Schedules a draft. `mailboxId` and `origin` are kept so the alarm can hand the draft to the sender
   * (the object doesn't otherwise know its own name) and build links to large attachments.
   */
  async scheduleDraft(
    id: string,
    when: number | { readonly inMs: number },
    context?: { readonly mailboxId: string; readonly origin: string | null },
    track?: { readonly opens: boolean; readonly clicks: boolean } | null,
    version?: number,
  ) {
    if (context) {
      this.store.setMeta("mailboxId", context.mailboxId)
      if (context.origin) this.store.setMeta("origin", context.origin)
    }
    return await this.apply(this.store.scheduleDraft(id, when, track ?? null, version))
  }

  async applyRule(
    rule: Rule,
    options: { readonly folder?: Folder | null; readonly cursor?: string | null; readonly limit?: number },
  ) {
    return await this.apply(this.store.applyRule(rule, options))
  }

  async assign(threadIds: ReadonlyArray<string>, assignee: string | null) {
    return await this.apply(this.store.assign(threadIds, assignee))
  }

  async failDraft(id: string, error: string, blockedReason: string | null = null) {
    return await this.apply(this.store.failDraft(id, error, blockedReason))
  }

  messageIdHolder(messageId: string) {
    return this.store.messageIdHolder(messageId)
  }

  async ensureLabel(name: string) {
    return await this.apply(this.store.ensureLabel(name))
  }

  async addLabelsToMessage(id: string, labelIds: ReadonlyArray<string>) {
    return await this.apply(this.store.addLabelsToMessage(id, labelIds))
  }

  hasAttachmentKey(key: string) {
    return this.store.hasAttachmentKey(key)
  }

  async setMessageId(id: string, messageId: string) {
    return await this.apply(this.store.setMessageId(id, messageId))
  }

  async unscheduleDraft(id: string) {
    return await this.apply(this.store.unscheduleDraft(id))
  }

  async deleteDraft(id: string) {
    return await this.apply(this.store.deleteDraft(id))
  }
}
