"use client"

import * as React from "react"

/**
 * The time, for a usage meter's countdown: a reading that comes back
 * unchanged renders nothing again, so the clock has to. Also moves on as
 * the tab is shown again, when a sleeping timer is behind.
 */
export function useQuotaNow(everyMs = 10_000): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const tick = () => {
      if (!document.hidden) setNow(Date.now())
    }
    const timer = window.setInterval(tick, everyMs)
    document.addEventListener("visibilitychange", tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", tick)
    }
  }, [everyMs])
  return now
}
