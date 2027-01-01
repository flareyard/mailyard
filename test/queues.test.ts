import { describe, expect, it } from "vitest"
import { CONSUMED_QUEUES, PARKED_QUEUES, SWEPT_QUEUES } from "../src/workers/queue.ts"
import config from "../wrangler.jsonc?raw"

/** JSONC to JSON: drop // comments that are not inside strings. */
const parseJsonc = (text: string) =>
  JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*/g, (_, s: string | undefined) => s ?? ""))

describe("wrangler.jsonc queues", () => {
  const wrangler = parseJsonc(config) as {
    queues: {
      producers: Array<{ binding: string; queue: string }>
      consumers: Array<{ queue: string; dead_letter_queue?: string; max_retries?: number }>
    }
  }

  it("binds a consumer, with a dead-letter queue, for every queue queue.ts routes", () => {
    const consumers = new Map(wrangler.queues.consumers.map((c) => [c.queue, c]))
    for (const queue of CONSUMED_QUEUES) {
      expect(consumers.get(queue), `no consumer for ${queue}`).toBeDefined()
      expect(consumers.get(queue)?.dead_letter_queue).toBe(`${queue}-dlq`)
    }
    expect([...consumers.keys()].sort()).toEqual([...CONSUMED_QUEUES, ...Object.keys(PARKED_QUEUES)].sort())
  })

  it("says what becomes of every dead letter: set aside, or swept from its record", () => {
    const deadLetters = wrangler.queues.consumers.flatMap((c) => c.dead_letter_queue ?? [])
    expect([...Object.keys(PARKED_QUEUES), ...Object.keys(SWEPT_QUEUES)].sort()).toEqual(deadLetters.sort())
  })

  it("produces to every queue the Worker sends to itself, and the mail-events lane", () => {
    expect(wrangler.queues.producers.map((p) => p.queue).sort()).toEqual(
      [
        "mailyard-automation-triggers",
        // Only to put back events it had set aside.
        "mailyard-email-events",
        "mailyard-inbound",
        // Produced for Hermes to consume (HAL-3306); Mailyard has no consumer of its own.
        "mailyard-mail-events",
        "mailyard-mailbox-send",
        "mailyard-send",
        "mailyard-webhooks",
      ].sort(),
    )
  })
})
