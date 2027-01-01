/**
 * Writes this checkout's OpenAPI document to a file, for `bun run api:types` in `web/`. It reads the API's
 * definition, so the types follow the code being edited and not whatever version is deployed.
 */
import { plugin } from "bun"
import * as OpenApi from "effect/http-api/OpenApi"

const out = process.argv[2]
if (!out) throw new Error("usage: bun tools/openapi/write.ts <file>")

// The definition imports modules that import Workers' own; none of them runs here.
plugin({
  name: "workers-modules",
  setup(build) {
    const classes = { DurableObject: class {}, WorkerEntrypoint: class {}, WorkflowEntrypoint: class {} }
    build.module("cloudflare:workers", () => ({ loader: "object", exports: { env: {}, ...classes } }))
    build.module("cloudflare:workflows", () => ({ loader: "object", exports: { NonRetryableError: Error } }))
    build.module("cloudflare:sockets", () => ({ loader: "object", exports: { connect: () => undefined } }))
  },
})
const { MailApi } = await import("../../src/http/Api.ts")
await Bun.write(out, JSON.stringify(OpenApi.fromApi(MailApi)))
