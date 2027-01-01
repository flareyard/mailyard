import { createFileRoute } from "@tanstack/react-router"
import { NotificationsPage } from "../../../settings/Notifications.tsx"

export const Route = createFileRoute("/_app/settings/notifications")({
  staticData: { title: "Notifications" },
  component: NotificationsPage,
})
