import { FULL_ACCOUNT_ACCESS, normalizeAccountAccess, type AccountAccess, type AccountArea } from "@ucch/protocol/plain"

import { useMe } from "@/lib/workspace-context"

/**
 * What a server admin let the signed-in account reach (Settings → Admin →
 * Users). Everything outside the shell, and for a server admin. The server
 * enforces it; the app only hides what would be refused.
 */
export function useAccountAccess(): AccountAccess {
  const me = useMe()
  if (!me || me.isServerAdmin) return FULL_ACCOUNT_ACCESS
  return normalizeAccountAccess(me.access)
}

/** The account area a rail section shows, or null for one every account sees. */
export function areaOfSection(sectionId: string): AccountArea | null {
  switch (sectionId) {
    case "database":
      return "database"
    case "terminal":
      return "terminal"
    case "knowledge":
      return "knowledge"
    default:
      return null
  }
}

/** Whether an account sees a rail section at all. */
export function sectionVisible(access: AccountAccess, sectionId: string): boolean {
  const area = areaOfSection(sectionId)
  return area === null || access[area] !== "none"
}
