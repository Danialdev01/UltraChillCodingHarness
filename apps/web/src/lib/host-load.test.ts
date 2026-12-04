import { describe, expect, it } from "vitest"
import { hostReadings } from "./host-load"

const GB = 1024 ** 3
const server = { id: "local", name: "Main server", local: true, online: true }
const cpu = { cpuCores: 4, cpuEstimated: false }

describe("hostReadings", () => {
  it("gives each resource its percent and the amounts behind it", () => {
    const rows = hostReadings({
      server,
      ...cpu,
      cpuPercent: 42.4,
      memory: { usedBytes: 4 * GB, totalBytes: 16 * GB },
      disk: { usedBytes: 90 * GB, totalBytes: 100 * GB },
      sampledAt: null,
    })
    expect(rows.map((r) => [r.id, r.percent, r.text, r.detail])).toEqual([
      ["cpu", 42.4, "42%", "4 cores"],
      ["memory", 25, "25%", "4 GB of 16 GB"],
      ["disk", 90, "90%", "90 GB of 100 GB"],
    ])
  })

  it("says Checking before the first reading, and Unknown for what the server cannot measure", () => {
    expect(hostReadings(null).map((r) => r.text)).toEqual(["Checking", "Checking", "Checking"])
    expect(hostReadings(null, true).map((r) => r.text)).toEqual(["Unavailable", "Unavailable", "Unavailable"])
    const rows = hostReadings({ server, ...cpu, cpuPercent: null, memory: null, disk: { usedBytes: 0, totalBytes: 0 }, sampledAt: null })
    expect(rows.map((r) => [r.percent, r.text])).toEqual([
      [null, "Unknown"],
      [null, "Unknown"],
      [null, "Unknown"],
    ])
  })
})
