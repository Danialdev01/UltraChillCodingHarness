"use client"

import * as React from "react"
import { LockIcon } from "lucide-react"
import type { AccountArea } from "@ucch/protocol/plain"

import { EmptyState } from "@/components/layout/empty-state"
import { useAccountAccess } from "@/lib/account-access"

const AREA_TITLES: Record<AccountArea, string> = {
  terminal: "the Terminal section",
  database: "database connections",
  knowledge: "the knowledge base",
  resources: "resource files",
}

/**
 * A section a server admin closed off for this account (Settings → Admin →
 * Users). The rail hides it already; this answers someone who follows an
 * old link instead of showing a page whose every request is refused.
 */
export function AreaGate({ area, children }: { area: AccountArea; children: React.ReactNode }) {
  const access = useAccountAccess()
  if (access[area] !== "none") return children
  return (
    <EmptyState
      icon={LockIcon}
      title={`Your account has no access to ${AREA_TITLES[area]}.`}
      description="Ask the server's admin to give you access."
    />
  )
}
