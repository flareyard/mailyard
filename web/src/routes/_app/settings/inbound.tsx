import { createFileRoute } from "@tanstack/react-router"
import { InboundPage } from "../../../settings/inbound/InboundPage.tsx"
import { type InboundSearch, validateInbound } from "../../../settings/inbound/logic.ts"

export const Route = createFileRoute("/_app/settings/inbound")({
  staticData: { title: "Undelivered mail" },
  validateSearch: (s: Record<string, unknown>): InboundSearch => validateInbound(s),
  component: InboundPage,
})
