import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import type { WorkPlace } from "@/lib/project-server"
import type { SidebarSession } from "@/lib/session-sidebar"

// Outside Next there is no router for the link to transition with.
vi.mock("@/lib/view-transitions", () => ({
  TransitionLink: ({ href, children, ...props }: { href: string; children?: React.ReactNode }) =>
    React.createElement("a", { href, ...props }, children),
}))

// Where it runs is asked of the API.
let place: WorkPlace = { kind: "cloud", label: "D1CVPS", online: true, reconnecting: false, synced: false }
vi.mock("@/lib/project-server", async (original) => ({ ...(await original<object>()), useWorkPlace: () => place }))

let usage: { data?: number; isError: boolean } = { isError: false }
vi.mock("@/lib/queries/workspace-sessions", () => ({ useSessionTokens: () => usage }))

const { SessionCard, SessionDetails, StatusBadge } = await import("./session-card")
const { HarnessIcon } = await import("@/components/harness-icon")

const session = (provider: string | null): SidebarSession => ({
  id: "s1",
  hash: "abcdefabcdef",
  title: "Identify project purpose",
  status: "idle",
  provider,
  model: null,
  lastTurn: "done",
  branch: "main",
  baseBranch: null,
  worktreeState: null,
  pinned: false,
  archivedAt: null,
  lastActivityAt: "2026-11-07T06:00:00Z",
  createdAt: "2026-11-07T05:00:00Z",
  createdByUserId: "u1",
  project: { id: "p1", hash: "bakery000001", name: "BakeryShop", stack: null },
})

const render = (provider: string | null, hideProject = false) =>
  renderToStaticMarkup(
    React.createElement(SessionCard, {
      session: session(provider),
      status: "settled",
      href: "/ws/p/bakery000001/abcdefabcdef",
      time: "6h",
      modelLabel: "Opus 5.5",
      workspaceId: "w1",
      now: Date.parse("2026-11-07T07:15:00Z"),
      hideProject,
      actions: [{ label: "Rename", onSelect: () => {} }],
    }),
  )

describe("StatusBadge", () => {
  it("says Enquiry, in the warning colour, for a session that waits for its person", () => {
    const html = renderToStaticMarkup(React.createElement(StatusBadge, { status: "waiting_input" }))
    expect(html).toContain("Enquiry")
    expect(html).toContain("text-warning")
  })
})

describe("SessionCard", () => {
  it.each([
    ["claude", "Claude Code"],
    ["codex", "Codex"],
    ["omp", "Default"],
    ["native", "Default"],
    ["gemini", "Agent"],
    [null, "Agent"],
  ])("shows the %s harness's mark, named for screen readers", (provider, name) => {
    const html = render(provider)
    expect(html).toContain(`aria-label="${name}"`)
    expect(html).toContain(`<title>${name}</title>`)
  })

  it("reads project, title, where it runs and age, and links to the session", () => {
    const html = render("claude")
    expect(html).toContain("BakeryShop")
    expect(html).toContain("Identify project purpose")
    expect(html).toContain(">D1CVPS<")
    // The harness's letters are gone; its mark stays.
    expect(html).not.toContain(">CC<")
    expect(html).toContain("6h")
    expect(html).toContain('href="/ws/p/bakery000001/abcdefabcdef"')
    // The details are described by the hover card.
    expect(html).toMatch(/aria-describedby="[^"]+"/)
  })

  it("says where it runs, with a dot for whether that is online", () => {
    const cloud = render("claude")
    expect(cloud).toContain("D1CVPS")
    expect(cloud.indexOf("bg-success")).toBeLessThan(cloud.indexOf("lucide-cloud"))
    expect(cloud).toContain("bg-success")
    expect(cloud).toContain(">Online<")
    place = { kind: "computer", label: "archlinux", online: false, reconnecting: false, synced: false }
    const away = render("claude")
    expect(away).toContain("archlinux")
    expect(away).toContain("bg-destructive")
    expect(away).toContain("archlinux is offline. Messages you send wait until it is back.")
    place = { ...place, kind: "cloud", label: "worker-2", reconnecting: true }
    const back = render("claude")
    expect(back).toContain("reconnecting")
    expect(back).not.toContain("bg-destructive")
    place = { kind: "cloud", label: "D1CVPS", online: true, reconnecting: false, synced: false }
  })

  it("leaves the project out inside its group", () => {
    expect(render("codex", true)).not.toContain("BakeryShop")
  })
})

describe("SessionDetails", () => {
  const details = (over: Partial<SidebarSession> = {}) =>
    renderToStaticMarkup(
      React.createElement(SessionDetails, {
        session: { ...session("claude"), ...over },
        status: "idle",
        branch: "main",
        modelLabel: "Opus 5.5",
        workspaceId: "w1",
        now: Date.parse("2026-11-07T07:15:00Z"),
      }),
    ).replace(/<[^>]+>/g, "")

  it("says the project, how long it has been active and what it spent", () => {
    usage = { data: 1_234_567, isError: false }
    const text = details()
    expect(text).toContain("BakeryShop · local repository")
    expect(text).toContain("Active for 2h 15m")
    expect(text).toContain("Tokens spent1.2M")
  })

  it("never shows a made-up count while loading or after a failure", () => {
    usage = { isError: false }
    expect(details()).not.toMatch(/Tokens spent\d/)
    usage = { isError: true }
    expect(details()).toContain("Tokens spentunavailable")
  })
})

describe("HarnessIcon", () => {
  it("tints Claude's mark and lets Codex's follow the theme", () => {
    expect(renderToStaticMarkup(React.createElement(HarnessIcon, { harness: "claude" }))).toContain('fill="#D97757"')
    expect(renderToStaticMarkup(React.createElement(HarnessIcon, { harness: "codex" }))).toContain('fill="currentColor"')
  })

  it("breathes while running, sized as asked", () => {
    const html = renderToStaticMarkup(React.createElement(HarnessIcon, { harness: "codex", size: 20, pulse: true }))
    expect(html).toContain('width="20"')
    expect(html).toContain("animate-pulse")
  })
})
