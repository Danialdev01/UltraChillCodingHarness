"use client"

import * as React from "react"
import { LaptopIcon } from "lucide-react"

import { useTheme } from "@/components/theme-provider"
import { Skeleton } from "@/components/ui/skeleton"
import { freeArea } from "@/lib/device-area"
import { peerBridge, useDesktopSide } from "@/lib/native-client"

/**
 * Settings → This device. What is on it is this computer's own page
 * (`/computer`), which the app draws over the space kept here: the site
 * cannot read or change what it holds. This page only says where the space
 * is, and that it is covered while a menu or dialog lies over it.
 */
export function ThisDevicePage() {
  const inApp = useDesktopSide() === "cloud"
  const { resolvedMode } = useTheme()
  const ref = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    const element = ref.current
    const place = peerBridge()?.placeDevice
    if (!inApp || !element || !place) return
    let frame = 0
    let last = ""
    const report = () => {
      frame = 0
      const area = freeArea(element)
      const next = JSON.stringify(area)
      if (next === last) return
      last = next
      void place(area, resolvedMode).catch(() => {})
    }
    const soon = () => {
      frame ||= requestAnimationFrame(report)
    }
    report()
    const size = new ResizeObserver(soon)
    size.observe(element)
    size.observe(document.documentElement)
    // Menus and dialogs come and go anywhere in the document, and move as they open.
    const tree = new MutationObserver(soon)
    tree.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "data-open", "data-closed", "class"] })
    window.addEventListener("resize", soon)
    document.addEventListener("transitionend", soon, true)
    document.addEventListener("animationend", soon, true)
    return () => {
      cancelAnimationFrame(frame)
      size.disconnect()
      tree.disconnect()
      window.removeEventListener("resize", soon)
      document.removeEventListener("transitionend", soon, true)
      document.removeEventListener("animationend", soon, true)
      void place(null, resolvedMode).catch(() => {})
    }
  }, [inApp, resolvedMode])

  if (!inApp) {
    return (
      <div className="mx-auto flex max-w-prose flex-col items-start gap-2 px-4 py-10 sm:px-8">
        <LaptopIcon className="text-muted-foreground size-5" aria-hidden />
        <h1 className="text-lg font-semibold">This device</h1>
        <p className="text-muted-foreground text-sm">Open this page in UCCH Native, on the computer you want to set up. A browser has nothing to change here.</p>
      </div>
    )
  }
  return (
    <div ref={ref} className="flex min-h-80 flex-1 flex-col gap-3 p-6" aria-label="This device" data-testid="this-device-area">
      <Skeleton className="h-5 w-40" />
      <Skeleton className="h-3 w-72 max-w-full" />
      <Skeleton className="h-32 w-full max-w-3xl" />
    </div>
  )
}
