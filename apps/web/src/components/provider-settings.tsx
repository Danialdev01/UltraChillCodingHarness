"use client"

import * as React from "react"
import { InlineError } from "@/components/layout/inline-error"
import dynamic from "next/dynamic"
import {
  AlertTriangleIcon,
  ArrowUpCircleIcon,
  BracesIcon,
  KeyRoundIcon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  StarIcon,
  TerminalIcon,
} from "lucide-react"

import type { LoginProgram } from "@/components/login-terminal-dialog"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { NativeSelect } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import { AccountsList } from "@/components/agent-accounts"
import { AntigravityRows } from "@/components/antigravity-settings"
import { AntigravityMark } from "@/components/icons/harness/antigravity"
import { ModelKeySettings } from "@/components/model-key-settings"
import {
  fetchAccounts,
  fetchProviders,
  hasAntigravity,
  showsAntigravity,
  refreshProviders,
  saveDefaultProvider,
  updateHarnesses,
  type AgentAccount,
  type HarnessUpdateResult,
  type ProviderCard,
  type ProviderId,
  type ProvidersResponse,
} from "@/lib/providers-api"
import { cn } from "@/lib/utils"
import { useMe } from "@/lib/workspace-context"
import { SessionStarterSection } from "@/components/session-timer"

// xterm comes with the sign-in dialogs, which most visits to settings never open.
const LoginTerminalDialog = dynamic(
  () => import("@/components/login-terminal-dialog").then((m) => m.LoginTerminalDialog),
  { ssr: false },
)
const ClaudeLoginDialog = dynamic(
  () => import("@/components/claude-login-dialog").then((m) => m.ClaudeLoginDialog),
  { ssr: false },
)

/** Where the Codex warning acknowledgement is remembered. */
const CODEX_ACK_KEY = "ucch:codex-warning-ack"

/** The providers this page lists. OMP is configured under the workspace's Harness settings. */
type ListedId = Exclude<ProviderId, "omp">

/** What the list shows of each provider: its tile, and a line saying what it is. */
const PROVIDER_META: Record<ListedId, { name: string; subtitle: string; tile: React.ReactNode }> = {
  claude: {
    name: "Claude Code",
    subtitle: "Runs the claude CLI on your Claude subscription.",
    tile: <span className="text-[11px] font-semibold tracking-tight">CC</span>,
  },
  codex: {
    name: "Codex",
    subtitle: "Runs the codex CLI on your ChatGPT subscription.",
    tile: <span className="text-[11px] font-semibold tracking-tight">Cx</span>,
  },
  native: {
    name: "Custom",
    subtitle: "The harness's own agent loop, billed to your OpenRouter or AnonRouter keys.",
    tile: <BracesIcon className="size-3.5" aria-hidden />,
  },
  antigravity: {
    name: "Antigravity",
    subtitle: "A pilot: Google's agy CLI on your personal Google account.",
    tile: <AntigravityMark size={14} />,
  },
}

type Tone = "ok" | "warn" | "muted"

/** A provider's state in a word, and the longer line under it. */
function providerStatus(card: ProviderCard): { badge: string; detail: string; tone: Tone } {
  if (card.id === "antigravity" && card.availability === "not_configured") {
    return { badge: "Not set up", detail: "Set up on the server first.", tone: "muted" }
  }
  if (card.id === "antigravity" && card.enabled) {
    switch (card.availability) {
      case "ready":
        return { badge: "Ready", detail: "Signed in · Personal", tone: "ok" }
      case "signed_out":
        return { badge: "Not signed in", detail: "Sign in with Google below.", tone: "warn" }
      case "incompatible":
        return { badge: "Unsupported", detail: "This agy version is not supported.", tone: "warn" }
      case "unavailable_node":
        return { badge: "Unavailable", detail: "Runs only on its pilot node.", tone: "muted" }
      default:
        return { badge: "Not installed", detail: "The agy executable was not found.", tone: "muted" }
    }
  }
  if (!card.enabled) return { badge: "Disabled", detail: "Turned off on this server.", tone: "muted" }
  if (!card.installed) {
    return card.id === "native"
      ? { badge: "Unavailable", detail: card.error ?? "The built-in loop is not available.", tone: "muted" }
      : { badge: "Not installed", detail: "The CLI was not found on this server.", tone: "muted" }
  }
  if (!card.authenticated) {
    return card.id === "native"
      ? { badge: "No key", detail: "Add an OpenRouter or AnonRouter key below.", tone: "warn" }
      : { badge: "Not signed in", detail: "Sign in an account below.", tone: "warn" }
  }
  const how =
    card.authMode === "subscription" ? "subscription" : card.authMode === "token" ? "token" : "API key"
  return {
    badge: "Ready",
    detail: card.id === "native" ? "API keys" : `Signed in · ${how}`,
    tone: card.authMode === "api-key" && card.id !== "native" ? "warn" : "ok",
  }
}

const DOT: Record<Tone, string> = {
  ok: "bg-ucch-active",
  warn: "bg-warning",
  muted: "bg-muted-foreground/50",
}

/**
 * A signed-in CLI provider's list line: its default account's context, or
 * for Codex how much of the session window that account has used.
 */
function accountLine(provider: "claude" | "codex", accounts: AgentAccount[] | null): string | null {
  const own = accounts?.filter((a) => a.provider === provider) ?? []
  const account = own.find((a) => a.isDefault && a.authenticated) ?? own.find((a) => a.authenticated)
  if (!account) return null
  const session = account.quota?.status === "ok" ? account.quota.windows?.find((w) => w.id === "session") : undefined
  if (provider === "codex" && session) return `Signed in · ${Math.round(session.usedPercent)}% used`
  return `Signed in · ${account.context === "work" ? "Work" : "Personal"}`
}

/** Width of an element, kept current: the card lays out by its own width, not the window's. */
function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number | null] {
  const ref = React.useRef<T>(null)
  const [width, setWidth] = React.useState<number | null>(null)
  React.useEffect(() => {
    const node = ref.current
    if (!node) return
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? null))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return [ref, width]
}

/**
 * The agent providers: which backend answers a turn, and whether each one
 * is ready to.
 *
 * A header with the last check, the default for new threads, then one card
 * holding the providers as a list on the left and the chosen one's details
 * on the right (stacked when the card is narrow). Claude Code and Codex need
 * the vendor's CLI signed in on the server, and this is where that happens
 * -- in a terminal, running the CLI's own login flow, so the server never
 * handles the credential. The Custom loop needs a model-provider key, which
 * is added in its own panel: the default OpenRouter key, and any number of
 * named OpenRouter or AnonRouter keys.
 *
 * What it shows comes from probing the CLIs themselves. A masked account
 * label is the most any of it reveals.
 */
export function ProviderSettings({
  workspaceId,
  readOnly = false,
  workspaceCustom,
}: {
  /**
   * Set on the workspace's Harness page: the cards are that workspace's
   * dedicated subscription rather than your own, and the account-only
   * parts -- the default provider, the OpenRouter key -- are left out.
   */
  workspaceId?: string
  /** Shown, but nothing can be changed: a member looking at the workspace's subscription. */
  readOnly?: boolean
  /**
   * The workspace's Custom card's body: its own OpenRouter key, in place of
   * the account's named keys. Given a reload to call when the key changes.
   */
  workspaceCustom?: (onChanged: () => void) => React.ReactNode
}) {
  const [data, setData] = React.useState<ProvidersResponse | null>(null)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [refreshing, setRefreshing] = React.useState(false)
  const [checkedAt, setCheckedAt] = React.useState<Date | null>(null)
  const [login, setLogin] = React.useState<{ program: LoginProgram; profileId?: string } | null>(null)
  const [accounts, setAccounts] = React.useState<AgentAccount[] | null>(null)
  const [selected, setSelected] = React.useState<ListedId | null>(null)
  const isServerAdmin = useMe()?.isServerAdmin ?? false
  const [updating, setUpdating] = React.useState(false)
  const [updateResults, setUpdateResults] = React.useState<HarnessUpdateResult[] | null>(null)
  const [updateError, setUpdateError] = React.useState<string | null>(null)

  /**
   * `fresh` is a full refresh: the server re-reads PATH and probes every CLI
   * again, so one installed since it started shows up without a restart.
   */
  const load = React.useCallback(async (fresh: boolean) => {
    setRefreshing(true)
    try {
      const [providers, list] = await Promise.all([
        fresh ? refreshProviders(workspaceId) : fetchProviders(false, workspaceId),
        fetchAccounts(workspaceId, fresh),
      ])
      setData(providers)
      setAccounts(list)
      setLoadError(null)
      setCheckedAt(new Date())
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Could not load providers.")
    } finally {
      setRefreshing(false)
    }
  }, [workspaceId])

  React.useEffect(() => {
    void load(false)
  }, [load])

  if (loadError && !data) {
    return <InlineError>{loadError}</InlineError>
  }

  const cards = data?.providers ?? null
  // The workspace's Custom card is listed when the page can show its key (`workspaceCustom`).
  const order: ListedId[] = workspaceId && !workspaceCustom ? ["claude", "codex"] : ["claude", "codex", "native"]
  // The pilot is personal: listed for its one user (and for an admin while
  // it is not set up), never on a workspace's page.
  if (!workspaceId && showsAntigravity(cards)) order.push("antigravity")
  // Only a provider that can run is offered as the default.
  const defaultOrder = order.filter((id) => id !== "antigravity" || hasAntigravity(cards))
  const defaultProvider = workspaceId ? null : (data?.defaultProvider ?? null)
  const listedDefault = order.find((id) => id === defaultProvider) ?? null
  const current: ListedId = selected ?? listedDefault ?? order[0]!
  const Heading = workspaceId ? "h2" : "h1"

  async function runUpdate() {
    setUpdating(true)
    setUpdateError(null)
    setUpdateResults(null)
    try {
      const list = await updateHarnesses()
      setUpdateResults(list)
      if (list.some((r) => r.outcome === "updated")) void load(true)
    } catch (e) {
      setUpdateError(e instanceof Error ? e.message : "Could not update the harnesses.")
    } finally {
      setUpdating(false)
    }
  }

  async function makeDefault(provider: ProviderId) {
    await saveDefaultProvider(provider === "native" ? null : provider)
    setData((was) => (was ? { ...was, defaultProvider: provider } : was))
  }

  return (
    <div className="flex flex-col gap-7">
      <section aria-labelledby="providers-heading" className="flex w-full flex-col gap-3">
        {/* A: header row */}
        <div className="flex items-center justify-between gap-3">
          <Heading id="providers-heading" className={cn("font-semibold", workspaceId ? "text-sm" : "text-lg")}>
            AI providers
          </Heading>
          <div className="flex items-center gap-1">
            {isServerAdmin && !workspaceId && <UpdateHarnessesButton busy={updating} onRun={() => void runUpdate()} />}
            <Button
              variant="ghost"
              className="text-muted-foreground h-[30px] gap-1.5 px-2.5 text-xs"
              onClick={() => void load(true)}
              disabled={refreshing}
              title="Refresh providers: look for a newly installed Claude Code or Codex"
            >
              <RefreshCwIcon className={cn("size-[13px]", refreshing && "animate-spin")} />
              {refreshing
                ? "Refreshing…"
                : checkedAt
                  ? `Checked ${checkedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
                  : "Refresh providers"}
            </Button>
          </div>
        </div>

        {(updateResults || updateError) && (
          <HarnessUpdateResults
            results={updateResults}
            error={updateError}
            onDismiss={() => {
              setUpdateResults(null)
              setUpdateError(null)
            }}
          />
        )}

        {data && !data.cliEnabled && (
          <p className="border-warning/40 bg-warning-soft text-warning flex gap-2 rounded-[10px] border px-4 py-3 text-sm">
            <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span>
              The Claude Code and Codex providers are disabled on this server. Until the container
              runtime lands they run the CLI on the host, so production needs{" "}
              <code className="font-mono">AGENT_ALLOW_HOST_SHELL=true</code>, the same flag the
              terminal needs.
            </span>
          </p>
        )}

        {/* B: default-provider card */}
        {!workspaceId && (
          <DefaultProviderCard
            value={data?.defaultProvider ?? "native"}
            cards={cards}
            order={defaultOrder}
            onChoose={makeDefault}
          />
        )}

        {/* C: list and detail card */}
        <ProvidersCard
          cards={cards}
          order={order}
          current={current}
          defaultProvider={listedDefault}
          onSelect={setSelected}
          onMakeDefault={workspaceId || readOnly ? undefined : makeDefault}
          onRefresh={() => void load(true)}
          lines={{ claude: accountLine("claude", accounts), codex: accountLine("codex", accounts) }}
          renderDetail={(id, compact) => {
            const card = cards?.[id] ?? null
            if (id === "antigravity") {
              return (
                <AntigravityRows
                  card={card}
                  account={accounts?.find((a) => a.provider === "antigravity") ?? null}
                  onChanged={() => void load(true)}
                />
              )
            }
            if (id === "native") {
              return workspaceCustom ? workspaceCustom(() => void load(true)) : <NativeRows onChanged={() => void load(true)} />
            }
            const list = accounts?.filter((a) => a.provider === id) ?? null
            const props = {
              card,
              accounts: list,
              canLogin: !readOnly,
              readOnly,
              workspaceId,
              compact,
              onChanged: () => void load(true),
            }
            return id === "claude" ? (
              <ClaudeRows {...props} onLogin={(account) => setLogin({ program: "claude-login", profileId: account.id })} />
            ) : (
              <CodexRows {...props} onLogin={(account) => setLogin({ program: "codex-login", profileId: account.id })} />
            )
          }}
        />
      </section>

      {/* D: session starter, every Claude Code and Codex account's weekly times */}
      <SessionStarterSection
        accounts={accounts}
        workspaceId={workspaceId}
        readOnly={readOnly}
        onChanged={() => void load(false)}
      />

      {login?.program === "claude-login" && (
        <ClaudeLoginDialog
          credentialWorkspaceId={workspaceId}
          profileId={login.profileId}
          open
          onOpenChange={(open) => {
            if (!open) {
              setLogin(null)
              void load(true)
            }
          }}
          onSignedIn={() => void load(true)}
        />
      )}
      {login?.program === "codex-login" && (
        <LoginTerminalDialog
          credentialWorkspaceId={workspaceId}
          profileId={login.profileId}
          open
          onOpenChange={(open) => {
            if (!open) {
              setLogin(null)
              void load(true)
            }
          }}
          onExited={() => void load(true)}
        />
      )}
    </div>
  )
}

/** The words for one CLI's update result. */
function harnessLine(r: HarnessUpdateResult): { text: string; tone: Tone } {
  switch (r.outcome) {
    case "updated":
      return { text: r.previous ? `${r.previous} → ${r.installed}` : `Installed ${r.installed}`, tone: "ok" }
    case "current":
      return { text: `Up to date · ${r.installed ?? r.latest}`, tone: "muted" }
    case "skipped":
      return { text: r.message ?? "Skipped", tone: "warn" }
    case "failed":
      return { text: r.message ?? "Update failed", tone: "warn" }
  }
}

/**
 * Server admins: one click checks Claude Code, Codex and Antigravity against
 * their latest releases and installs the newer ones on this server. The
 * update lands beside the image's copy and takes over from the next turn; a
 * turn already running keeps the version it started with.
 */
function UpdateHarnessesButton({
  busy,
  onRun,
}: {
  busy: boolean
  onRun: () => void
}) {
  return (
    <Button
      variant="ghost"
      className="text-muted-foreground h-[30px] gap-1.5 px-2.5 text-xs"
      onClick={onRun}
      disabled={busy}
      title="Check Claude Code, Codex and Antigravity for newer releases and install them on this server"
    >
      <ArrowUpCircleIcon className={cn("size-[13px]", busy && "animate-pulse")} />
      {busy ? "Updating harnesses…" : "Update harnesses"}
    </Button>
  )
}

/** What the last Update harnesses did, one line per CLI. */
function HarnessUpdateResults({
  results,
  error,
  onDismiss,
}: {
  results: HarnessUpdateResult[] | null
  error: string | null
  onDismiss: () => void
}) {
  return (
    <div className="bg-card flex items-start gap-3 rounded-[10px] border px-4 py-3" role="status">
      {error ? (
        <p className="text-warning flex-1 text-sm">{error}</p>
      ) : (
        <ul className="grid flex-1 gap-x-6 gap-y-2 sm:grid-cols-3" aria-label="Harness update results">
          {results?.map((r) => {
            const line = harnessLine(r)
            return (
              <li key={r.id} className="flex min-w-0 items-start gap-2 text-xs">
                <span className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", DOT[line.tone])} aria-hidden />
                <span className="flex min-w-0 flex-col">
                  <span className="font-medium">{r.label}</span>
                  <span className="text-muted-foreground break-words">{line.text}</span>
                </span>
              </li>
            )
          })}
        </ul>
      )}
      <Button variant="ghost" className="text-muted-foreground h-6 px-2 text-xs" onClick={onDismiss}>
        Dismiss
      </Button>
    </div>
  )
}

function DefaultProviderCard({
  value,
  cards,
  order,
  onChoose,
}: {
  value: ProviderId
  cards: Record<ProviderId, ProviderCard> | null
  order: ListedId[]
  onChoose: (provider: ProviderId) => Promise<void>
}) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  async function choose(provider: ProviderId) {
    setBusy(true)
    setError(null)
    try {
      await onChoose(provider)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="@container bg-card rounded-[10px] border">
      <SettingsRow
        first
        title={<label htmlFor="default-provider">New threads start on</label>}
        description="Used when the composer doesn't choose. A thread stays on the provider its first message ran under; switching means a new thread."
      >
        {/* Before the cards arrive the pick is a guess; a bar, not a wrong value. */}
        {!cards ? (
          <Skeleton className="h-8 w-[200px] @max-[480px]:w-full" />
        ) : (
          <div className="w-[200px] @max-[480px]:w-full">
            <NativeSelect id="default-provider" value={value} onChange={(id) => void choose(id as ProviderId)} disabled={busy}>
              {order.map((id) => (
                <option key={id} value={id}>
                  {PROVIDER_META[id].name}
                </option>
              ))}
              {!order.some((id) => id === value) && <option value={value}>{cards[value]?.label ?? value}</option>}
            </NativeSelect>
          </div>
        )}
      </SettingsRow>
      {error && <p className="text-destructive px-5 pb-4 text-sm">{error}</p>}
    </div>
  )
}

/**
 * One row of settings: the label and its line on the left, the control on
 * the right. Below 480px of card the control wraps under the text.
 */
function SettingsRow({
  title,
  description,
  children,
  first = false,
  align = "center",
  className,
}: {
  title: React.ReactNode
  description?: React.ReactNode
  children?: React.ReactNode
  first?: boolean
  /** `start` for a row whose text runs to several lines. */
  align?: "center" | "start"
  className?: string
}) {
  return (
    <div
      className={cn(
        "flex justify-between gap-x-6 gap-y-2.5 px-5 py-4 @max-[480px]:flex-wrap",
        align === "center" ? "items-center" : "items-start",
        !first && "border-t",
        className,
      )}
    >
      <div className="min-w-0 flex-[0_1_auto]">
        <div className="text-sm font-medium">{title}</div>
        {description && <div className="text-muted-foreground mt-0.5 max-w-[420px] text-xs leading-relaxed">{description}</div>}
      </div>
      {children !== undefined && (
        <div className={cn("flex shrink-0 items-center justify-end @max-[480px]:justify-start", align === "start" && "pt-0.5")}>
          {children}
        </div>
      )}
    </div>
  )
}

function Tile({ id, size }: { id: ListedId; size: 30 | 32 }) {
  return (
    <span
      aria-hidden
      className={cn(
        "bg-muted text-foreground flex shrink-0 items-center justify-center rounded-lg border",
        size === 30 ? "size-[30px]" : "size-8",
      )}
    >
      {PROVIDER_META[id].tile}
    </span>
  )
}

function StatusBadge({ card }: { card: ProviderCard | null }) {
  if (!card) return <Skeleton className="h-5 w-16 rounded-full" />
  const status = providerStatus(card)
  return (
    <span
      className={cn(
        "inline-flex h-5 items-center gap-1.5 rounded-full border px-2 text-xs",
        status.tone === "ok" && "border-ucch-active/40 text-ucch-active",
        status.tone === "warn" && "border-warning/40 bg-warning-soft text-warning",
        status.tone === "muted" && "text-muted-foreground",
      )}
    >
      <span className={cn("size-1.5 rounded-full", DOT[status.tone])} aria-hidden />
      {status.badge}
    </span>
  )
}

function ProvidersCard({
  cards,
  order,
  current,
  defaultProvider,
  onSelect,
  onMakeDefault,
  onRefresh,
  footer,
  lines,
  renderDetail,
}: {
  cards: Record<ProviderId, ProviderCard> | null
  order: ListedId[]
  current: ListedId
  defaultProvider: ListedId | null
  onSelect: (id: ListedId) => void
  onMakeDefault?: (id: ListedId) => Promise<void>
  onRefresh: () => void
  footer?: React.ReactNode
  lines?: Partial<Record<ListedId, string | null>>
  renderDetail: (id: ListedId, compact: boolean) => React.ReactNode
}) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const compact = width !== null && width < 480
  const card = cards?.[current] ?? null

  return (
    <div ref={ref} className="@container bg-card flex flex-wrap overflow-hidden rounded-[10px] border">
      {/* Left: the list */}
      <div
        role="tablist"
        aria-orientation="vertical"
        aria-label="Providers"
        className="flex basis-full flex-col border-b @min-[700px]:max-w-[280px] @min-[700px]:flex-[1_1_250px] @min-[700px]:border-r @min-[700px]:border-b-0"
      >
        {order.map((id) => (
          <ListItem
            key={id}
            id={id}
            card={cards?.[id] ?? null}
            selected={id === current}
            isDefault={id === defaultProvider}
            line={lines?.[id]}
            onSelect={() => onSelect(id)}
          />
        ))}
        <div className="flex-1" />
        {footer && <div className="border-t px-[18px] py-3">{footer}</div>}
      </div>

      {/* Right: the chosen provider */}
      <div role="tabpanel" aria-label={PROVIDER_META[current].name} className="flex min-w-0 flex-[999_1_420px] flex-col">
        <div className="flex items-center gap-3 px-5 py-[18px]">
          <Tile id={current} size={32} />
          <div className="min-w-0 flex-1">
            <div className="truncate text-base leading-5 font-semibold">{PROVIDER_META[current].name}</div>
            <div className="text-muted-foreground truncate text-[12.5px] leading-[18px]">{PROVIDER_META[current].subtitle}</div>
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={`More for ${PROVIDER_META[current].name}`}
              className="text-muted-foreground hover:text-foreground hover:bg-muted aria-expanded:bg-muted grid size-[30px] shrink-0 place-items-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <MoreHorizontalIcon className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-48">
              {onMakeDefault && (
                <DropdownMenuItem
                  disabled={current === defaultProvider || !card}
                  onClick={() => void onMakeDefault(current).catch(() => {})}
                >
                  <StarIcon />
                  {current === defaultProvider ? "Default for new threads" : "Make default"}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={onRefresh}>
                <RefreshCwIcon />
                Check again
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {renderDetail(current, compact)}
      </div>
    </div>
  )
}

function ListItem({
  id,
  card,
  selected,
  isDefault,
  line,
  onSelect,
}: {
  id: ListedId
  card: ProviderCard | null
  /** What a ready provider's second line says, in place of how it is signed in. */
  line?: string | null
  selected: boolean
  isDefault: boolean
  onSelect: () => void
}) {
  const status = card ? providerStatus(card) : null
  const version = card?.version ? `v${card.version}` : id === "native" ? "built-in" : null
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onSelect}
      className={cn(
        "flex w-full items-center gap-3 border-b px-4 py-3.5 text-left transition-colors outline-none",
        "hover:bg-muted/50 focus-visible:bg-muted/60",
        // Inset, so the bar takes no room and nothing shifts when it moves.
        selected && "bg-muted/40 shadow-[inset_2px_0_0_var(--color-foreground)]",
      )}
    >
      <Tile id={id} size={30} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="max-w-full shrink-0 truncate text-sm leading-5 font-medium">{PROVIDER_META[id].name}</span>
          {/* The version gives way before the name does. */}
          {version && <span className="text-muted-foreground min-w-0 truncate font-mono text-[11px]">{version}</span>}
        </span>
        <span className="flex min-w-0 items-center gap-1.5">
          {status ? (
            <>
              <span className={cn("size-1.5 shrink-0 rounded-full", DOT[status.tone])} aria-hidden />
              <span className="text-muted-foreground truncate text-xs leading-[18px]">
                {status.tone === "ok" ? (line ?? status.detail) : status.badge}
              </span>
            </>
          ) : (
            <Skeleton className="h-3 w-24" />
          )}
        </span>
      </span>
      {isDefault && (
        <span className="text-muted-foreground inline-flex h-5 shrink-0 items-center rounded-full border px-2 text-[11px]">
          Default
        </span>
      )}
    </button>
  )
}

function StatusRow({ card }: { card: ProviderCard | null }) {
  return (
    <SettingsRow title="Status" description={card ? providerStatus(card).detail : <Skeleton className="mt-1 h-3 w-36" />}>
      <StatusBadge card={card} />
    </SettingsRow>
  )
}

function VersionRow({ card }: { card: ProviderCard | null }) {
  return (
    <SettingsRow
      title="CLI version"
      description={
        !card ? (
          <Skeleton className="mt-1 h-3 w-32" />
        ) : card.installed ? (
          "Detected on this server."
        ) : (
          <span className="font-mono">{card.error ?? "Not found on this server."}</span>
        )
      }
    >
      {card ? (
        <span className="text-muted-foreground font-mono text-xs">{card.version ? `v${card.version}` : "—"}</span>
      ) : (
        <Skeleton className="h-4 w-14" />
      )}
    </SettingsRow>
  )
}

function ModelsRow({ card, description }: { card: ProviderCard | null; description: string }) {
  const models = card?.models ?? []
  const shown = models.slice(0, 3).map((m) => m.name)
  return (
    <SettingsRow title="Models" description={description}>
      {!card ? (
        <Skeleton className="h-4 w-20" />
      ) : models.length === 0 ? (
        <span className="text-muted-foreground text-xs">{card.id === "native" ? "Full catalogue" : "None listed"}</span>
      ) : (
        <span
          className="text-muted-foreground block max-w-[220px] truncate text-xs"
          title={models.map((m) => m.name).join(", ")}
        >
          {shown.join(", ")}
          {models.length > shown.length ? ` +${models.length - shown.length}` : ""}
        </span>
      )}
    </SettingsRow>
  )
}

function WarningRows({ warnings }: { warnings: string[] }) {
  return warnings.map((warning) => (
    <SettingsRow
      key={warning}
      align="start"
      title={
        <span className="text-warning flex items-center gap-1.5">
          <AlertTriangleIcon className="size-3.5" aria-hidden />
          Warning
        </span>
      }
      description={warning}
    />
  ))
}

function AccountsHeading({ intro }: { intro?: React.ReactNode }) {
  return (
    <>
      <h3 className="px-5 pt-6 pb-1 text-sm font-semibold">Accounts</h3>
      {intro && <p className="text-muted-foreground max-w-[560px] px-5 pt-1 text-xs leading-relaxed">{intro}</p>}
    </>
  )
}

interface CliRowsProps {
  card: ProviderCard | null
  accounts: AgentAccount[] | null
  canLogin: boolean
  readOnly: boolean
  workspaceId: string | undefined
  compact: boolean
  onLogin: (account: AgentAccount) => void
  onChanged: () => void
}

function ClaudeRows({ card, accounts, canLogin, readOnly, workspaceId, compact, onLogin, onChanged }: CliRowsProps) {
  const usable = Boolean(card?.enabled && card.installed)
  return (
    <>
      <StatusRow card={card} />
      <VersionRow card={card} />
      <ModelsRow card={card} description="What the composer offers for Claude Code." />
      <WarningRows warnings={card?.warnings ?? []} />
      <AccountsHeading
        intro={
          <>
            You sign in through the CLI&apos;s own login, in a terminal here: the server never reads, stores or
            forwards the credential.
          </>
        }
      />
      <AccountsList
        provider="claude"
        accounts={accounts}
        workspaceId={workspaceId}
        readOnly={readOnly}
        canSignIn={usable && canLogin}
        compact={compact}
        onSignIn={onLogin}
        onChanged={onChanged}
      />
    </>
  )
}

function CodexRows({ card, accounts, canLogin, readOnly, workspaceId, compact, onLogin, onChanged }: CliRowsProps) {
  const [acknowledged, setAcknowledged] = React.useState(false)

  React.useEffect(() => {
    try {
      setAcknowledged(globalThis.localStorage?.getItem(CODEX_ACK_KEY) === "1")
    } catch {
      /* not remembered */
    }
  }, [])

  function acknowledge(next: boolean) {
    setAcknowledged(next)
    try {
      if (next) globalThis.localStorage?.setItem(CODEX_ACK_KEY, "1")
      else globalThis.localStorage?.removeItem(CODEX_ACK_KEY)
    } catch {
      /* not remembered */
    }
  }

  const usable = Boolean(card?.enabled && card.installed)
  // The first warning is the spec's own text; the rest are probe findings.
  const [advisory, ...findings] = card?.warnings ?? []

  return (
    <>
      <StatusRow card={card} />
      <VersionRow card={card} />
      <ModelsRow card={card} description="What the composer offers for Codex." />
      {advisory && (
        <SettingsRow
          align="start"
          title={
            <span className="text-warning flex items-center gap-1.5">
              <AlertTriangleIcon className="size-3.5" aria-hidden />
              Before you sign in
            </span>
          }
          description={
            <>
              {advisory} Signing in needs your word that this is your own machine and your own repositories.
            </>
          }
        >
          <label className="flex items-center gap-2 text-xs whitespace-nowrap">
            <input type="checkbox" checked={acknowledged} onChange={(e) => acknowledge(e.target.checked)} />
            I understand
          </label>
        </SettingsRow>
      )}
      <WarningRows warnings={findings} />
      <AccountsHeading />
      <AccountsList
        provider="codex"
        accounts={accounts}
        workspaceId={workspaceId}
        readOnly={readOnly}
        canSignIn={usable && canLogin && acknowledged}
        compact={compact}
        onSignIn={onLogin}
        onChanged={onChanged}
      />
    </>
  )
}

function NativeRows({ onChanged }: { onChanged: () => void }) {
  return (
    <>
      <h3 className="flex items-center gap-2 border-t px-5 pt-5 pb-1 text-sm font-semibold">
        <KeyRoundIcon className="text-muted-foreground size-4" aria-hidden />
        API keys
      </h3>
      <p className="text-muted-foreground max-w-[560px] px-5 pt-1 text-xs leading-relaxed">
        Encrypted at rest and decrypted only for the call that needs them.
      </p>
      {/* A key added or removed changes whether Custom is ready. */}
      <div className="flex flex-col gap-6 px-5 pt-4 pb-5">
        <ModelKeySettings onChanged={onChanged} />
      </div>
    </>
  )
}

