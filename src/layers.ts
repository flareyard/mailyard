import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Bindings, type Env } from "./Bindings.ts"
import { encodeRendered } from "./domain/outbox.ts"
import { SecretBox, WebhookQueue } from "./domain/webhooks.ts"
import { ImapConnector } from "./imports/importer.ts"
import { InboundQueue } from "./inbound/pipeline.ts"
import { BlobStore, Ids, Sender, SenderCloudflareWithSmtpFallback } from "./kit/index.ts"
import { workerSmtpTransport } from "./kit/smtp-worker.ts"
import { Assistant } from "./services/Assistant.ts"
import { Classifier } from "./services/Classifier.ts"
import { CloudflareEmail } from "./services/CloudflareEmail.ts"
import { CloudflareZones } from "./services/CloudflareZones.ts"
import { Database } from "./services/Database.ts"
import { Dns } from "./services/Dns.ts"
import { DocumentText } from "./services/DocumentText.ts"
import { Governor } from "./services/Governor.ts"
import { Mailboxes } from "./services/Mailboxes.ts"
import { SendQueue } from "./services/SendQueue.ts"

/** Where the in-memory sender keeps the last message it took for an address. */
export const localMailKey = (recipient: string) => `dev/sent/${recipient.trim().toLowerCase()}.json`

/**
 * The in-memory sender delivers nothing, so a sign-in link or an invitation "sent" by a local Mailyard
 * would be lost: Mailyard keeps no copy of its own mail (see `dropSystemCopy`). This leaves the last
 * message for each recipient in the local bucket, for a developer, the end-to-end script and the tests.
 */
const memorySender = (env: Env) =>
  Layer.effect(
    Sender,
    Effect.gen(function* () {
      const memory = yield* Sender
      return Sender.of({
        send: (message) =>
          memory
            .send(message)
            .pipe(
              Effect.tap(() =>
                Effect.promise(() =>
                  Promise.all(
                    message.to.map((to) => env.STORE.put(localMailKey(to.email), encodeRendered(message))),
                  ),
                ),
              ),
            ),
      })
    }),
  ).pipe(Layer.provide(Sender.layerMemory))

/** Email Service with optional SMTP fallback, or the in-memory sender when MAILYARD_SENDER=memory. */
const senderLayer = (env: Env) => {
  if (env.MAILYARD_SENDER === "memory") return memorySender(env)
  if (!env.EMAIL)
    throw new Error("No EMAIL (send_email) binding; set MAILYARD_SENDER=memory for local tests.")
  const smtp =
    env.SMTP_HOST && env.SMTP_USERNAME && env.SMTP_PASSWORD
      ? {
          config: {
            host: env.SMTP_HOST,
            port: Number(env.SMTP_PORT ?? "465"),
            username: env.SMTP_USERNAME,
            password: env.SMTP_PASSWORD,
          },
          transport: workerSmtpTransport,
        }
      : undefined
  return SenderCloudflareWithSmtpFallback(env.EMAIL, smtp)
}

/** Every service the app's handlers and consumers use, built from the Worker's bindings. */
export const appLayer = (env: Env) => {
  const bindings = Layer.succeed(Bindings, env)
  return Layer.mergeAll(
    Database.layer,
    SendQueue.layer,
    WebhookQueue.layer,
    InboundQueue.layer,
    Mailboxes.layer,
    Dns.layerDoh(),
    Classifier.fromEnv(env),
    Assistant.fromEnv(env),
    DocumentText.fromEnv(env),
    ImapConnector.layer,
    SecretBox.layer,
    CloudflareEmail.layer,
    CloudflareZones.layer,
    Governor.layer.pipe(Layer.provide(CloudflareEmail.layer)),
    BlobStore.layerR2(env.STORE),
    senderLayer(env).pipe(Layer.provideMerge(Ids.layer)),
  ).pipe(Layer.provideMerge(bindings))
}
