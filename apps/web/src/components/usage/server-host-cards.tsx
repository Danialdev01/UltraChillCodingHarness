"use client"

import { DockerContainersCard } from "./usage-docker-card"
import { MetricsUrlCard } from "./metrics-url-card"
import { TurnTimingCard } from "./turn-timing-card"
import { useServerResources } from "./usage-server-cards"

/**
 * Settings → Admin → Servers, under the fleet: this server's own Docker
 * host (what agents, terminals and shells started, and UCCH's own, locked),
 * where agent turns' time goes, and the secret live-metrics URL. All only
 * for whoever may change the server's settings, as they were on Usage.
 */
export function ServerHostCards() {
  const resources = useServerResources()
  if (!resources.view?.canEdit) return null
  return (
    <>
      <DockerContainersCard resources={resources} />
      <TurnTimingCard />
      <MetricsUrlCard />
    </>
  )
}
