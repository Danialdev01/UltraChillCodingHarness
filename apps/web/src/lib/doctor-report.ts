import type { NodeCheck, NodeDoctorReport } from "@ucch/protocol"

export const CHECK_TITLES: Record<NodeCheck["id"], string> = {
  docker: "Docker",
  dns: "Name lookup",
  tls: "Certificate",
  main: "Server",
  clock: "Clock",
  websocket: "Live connection",
  version: "Version",
  disk: "Disk",
  link: "Link",
}

/** The report as text to paste into a message. */
export function reportText(report: NodeDoctorReport): string {
  return [
    `UCCH connection report, ${report.at}`,
    `Release ${report.version}, ${report.system}`,
    "",
    ...report.checks.map((c) => `[${c.status}] ${CHECK_TITLES[c.id]}: ${c.detail}${c.fix && c.status !== "ok" ? ` (${c.fix})` : ""}`),
  ].join("\n")
}
