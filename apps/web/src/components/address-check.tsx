"use client"

import { CheckIcon, TriangleAlertIcon } from "lucide-react"
import type { AddressCheck, AddressProbe } from "@ucch/protocol"
import { isIpHost, isLocalHost, parseServerAddress } from "@ucch/protocol/plain"

const PROBLEM: Record<Exclude<AddressProbe, "ok">, string> = {
  dns: "The name was not found. Add its DNS record, or wait for a new one to spread.",
  certificate: "There is no valid HTTPS certificate for it yet.",
  refused: "Nothing accepted the connection. Check the port and the proxy in front of this server.",
  timeout: "It did not answer in time.",
  other: "Something else answered. Route it to this server’s port 3000, without a redirect.",
  failed: "It could not be reached.",
}

export const addressWorks = (check: AddressCheck) => check.app === "ok" && (check.preview === null || check.preview === "ok")

/** What the server found when it asked an address whether it is its own. */
export function AddressCheckResult({ check }: { check: AddressCheck }) {
  const row = (label: string, probe: AddressProbe) => (
    <li className="flex gap-2">
      {probe === "ok" ? (
        <CheckIcon className="text-success mt-0.5 size-4 shrink-0" aria-hidden="true" />
      ) : (
        <TriangleAlertIcon className="text-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
      )}
      <span className="min-w-0">
        <span className="font-medium">{label}:</span> {probe === "ok" ? "reaches this server." : PROBLEM[probe]}
      </span>
    </li>
  )
  return (
    <div role="status" className="flex flex-col gap-2 rounded-md border p-3 text-sm">
      <ul className="flex flex-col gap-2">
        {row("App", check.app)}
        {check.preview && row("Live previews", check.preview)}
      </ul>
      {!addressWorks(check) && (
        <p className="text-muted-foreground text-xs">
          You can save it anyway. Some networks cannot reach their own public address, so a working domain may fail here.
        </p>
      )}
    </div>
  )
}

/** The DNS records and routes an address needs, which UCCH cannot make itself. */
export function AddressNeeds({ value }: { value: string }) {
  const parsed = parseServerAddress(value)
  if (!parsed.ok) return null
  const { hostname, scheme } = parsed.address
  if (isIpHost(hostname)) return <p className="text-muted-foreground text-xs">Live previews need a domain. They will not work on an IP address.</p>
  if (isLocalHost(hostname)) return null
  return (
    <div className="text-muted-foreground flex flex-col gap-1.5 text-xs">
      <p>Point both names at this server, and route both to its port 3000{scheme === "https" ? " with HTTPS" : ""}:</p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        <dt>App</dt>
        <dd className="text-foreground font-mono break-all">{hostname}</dd>
        <dt>Live previews</dt>
        <dd className="text-foreground font-mono break-all">*.{hostname}</dd>
      </dl>
      {scheme === "https" ? (
        <p>Live previews need a wildcard certificate. On Cloudflare, set the * record to “DNS only”.</p>
      ) : (
        <p>Over plain http, passwords can be read on the way. Use https on the internet.</p>
      )}
    </div>
  )
}
