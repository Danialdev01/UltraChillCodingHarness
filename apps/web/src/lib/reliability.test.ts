import { describe, expect, it } from "vitest"

import { describeChange, describeFailures, describeRecoveryTime, type ReliabilityPeriod } from "./reliability"

const period = (turns: number, per100: number | null): ReliabilityPeriod => ({
  from: "", to: "", turns, neededPerson: 0, per100, failures: {}, retried: 0, recovered: 0, medianRecoveryMs: null, crashes: 0,
})
const change = (before: ReliabilityPeriod | null, now: ReliabilityPeriod) => describeChange({ day: now, fortnight: now, before })

describe("reliability wording", () => {
  it("compares only what can be compared", () => {
    expect(change(null, period(100, 1))).toContain("no earlier period")
    expect(change(period(10, 5), period(100, 1))).toContain("too few turns")
    expect(change(period(100, 6), period(100, 2))).toBe("Turns need a person 3.0× less often than before. The goal is 2×.")
    expect(change(period(100, 2), period(100, 4))).toContain("2.0× more often")
    expect(change(period(100, 4), period(100, 4))).toContain("about as often")
    expect(change(period(100, 4), period(100, 0))).toBe("No turn needed a person in the last 14 days.")
  })

  it("names failures and times in plain words", () => {
    expect(describeFailures({ auth: 1, transient: 4, crash: 0 })).toBe("4 provider not responding, 1 sign-in")
    expect(describeFailures({})).toBe("none")
    expect([null, 400, 45_000, 300_000, 5_400_000].map(describeRecoveryTime)).toEqual(["—", "1 s", "45 s", "5 min", "1.5 h"])
  })
})
