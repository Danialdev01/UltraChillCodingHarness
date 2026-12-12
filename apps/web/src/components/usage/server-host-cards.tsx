"use client"

import { DockerContainersCard } from "./usage-docker-card"
import { MetricsUrlCard } from "./metrics-url-card"
import { useServerResources } from "./usage-server-cards"

/**
 * Settings → Admin → Servers, under the fleet: this server's own Docker
 * host (what agents, terminals and shells started, and UCCH's own, locked)
 * and the secret live-metrics URL. Both only for whoever may change the
 * server's settings, as they were on Usage.
 */
export function ServerHostCards() {
  const resources = useServerResources()
  if (!resources.view?.canEdit) return null
  return (
    <>
      <DockerContainersCard resources={resources} />
      <MetricsUrlCard />
    </>
  )
}
