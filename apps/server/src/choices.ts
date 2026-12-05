import type { ChoiceOption, ProviderId } from "@ucch/protocol";
import type { ProviderCard } from "./providers.js";

/** What the person picked on a choice card: an option's id, or null for dismiss. */
export interface ChoiceAnswer {
  optionId: string | null;
  model?: string | undefined;
  /** When to carry on, for the option that waits. */
  at?: string | undefined;
}

/**
 * Choice cards something in this process is waiting on: a subagent whose
 * harness hit its limit holds its parent's tool call open until the person
 * picks how it carries on. In memory, like a permission prompt's wait: the
 * tool call it holds does not survive a restart either.
 */
export class ChoiceWaiters {
  readonly #open = new Map<string, (answer: ChoiceAnswer) => void>();

  /** Resolves with the answer, or with a dismissal when `signal` aborts first. */
  wait(requestId: string, signal: AbortSignal): Promise<ChoiceAnswer> {
    return new Promise((resolve) => {
      const settle = (answer: ChoiceAnswer) => {
        this.#open.delete(requestId);
        signal.removeEventListener("abort", onAbort);
        resolve(answer);
      };
      const onAbort = () => settle({ optionId: null });
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      this.#open.set(requestId, settle);
    });
  }

  /** Delivers an answer; false when nothing here waits on `requestId`. */
  answer(requestId: string, answer: ChoiceAnswer): boolean {
    const settle = this.#open.get(requestId);
    if (!settle) return false;
    settle(answer);
    return true;
  }
}

/** One harness as a limit card or the router sees it. */
export interface HarnessAvailability {
  provider: ProviderId;
  label: string;
  usable: boolean;
  blocker: string | null;
  /** Runs OpenRouter models, which the card asks the person to pick. */
  custom: boolean;
}

/**
 * The harnesses a subject could run a turn on now, from its provider
 * cards: Claude Code and Codex as their cards say, and "Custom" -- OMP, or
 * the native loop without it -- on the OpenRouter key. The same rules as
 * the composer's `providerBlocker`.
 */
export function harnessAvailability(
  cards: Record<ProviderId, ProviderCard>,
  options: { cliEnabled: boolean; ompEnabled: boolean },
): HarnessAvailability[] {
  const cli = (id: "claude" | "codex"): HarnessAvailability => {
    const card = cards[id];
    const blocker = !options.cliEnabled || !card.enabled
      ? "Disabled on this server"
      : !card.installed
        ? `${card.label} is not installed on the server`
        : !card.authenticated
          ? `Sign in to ${card.label} in Settings`
          : null;
    return { provider: id, label: card.label, usable: blocker === null, blocker, custom: false };
  };
  const keyed = cards.native.authenticated;
  // OMP is a process, so it is off with the other CLIs; the native loop is not.
  const omp = options.ompEnabled && options.cliEnabled;
  const custom: HarnessAvailability = {
    provider: omp ? "omp" : "native",
    label: "Custom (OpenRouter)",
    usable: keyed,
    blocker: keyed ? null : "Add an OpenRouter key in Settings",
    custom: true,
  };
  return [cli("claude"), cli("codex"), custom];
}

/**
 * The options of a limit card: every harness but the one that hit its
 * limit, each with why it cannot be picked when it cannot. Each asks for
 * the model to carry on with.
 */
export function limitOptions(
  harnesses: readonly HarnessAvailability[],
  limited: ProviderId,
  accounts: readonly LimitAccount[] = [],
): ChoiceOption[] {
  const same = (a: ProviderId, b: ProviderId) => a === b || (a !== "claude" && a !== "codex" && b !== "claude" && b !== "codex");
  const others = harnesses
    .filter((harness) => !same(harness.provider, limited))
    .map((harness) => ({
      id: harness.custom ? "custom" : harness.provider,
      label: harness.custom ? "Continue on an OpenRouter model" : `Continue on ${harness.label}`,
      provider: harness.provider,
      pickModel: true,
      ...(harness.custom ? { detail: "Billed to the OpenRouter key" } : {}),
      ...(harness.blocker ? { blocker: harness.blocker } : {}),
    }));
  // The person's other accounts of the limited provider: offered, never
  // taken by themselves (`thread.switch_harness` refuses an automatic move
  // between two accounts of one provider).
  const sameProvider = accounts.map((account) => ({
    id: `profile:${account.id}`,
    label: `Continue on another ${harnessLabel(limited)} account: ${account.label}`,
    provider: limited,
    profileId: account.id,
    pickModel: true,
    detail: "Plan limits assume individual use",
    ...(account.blocker ? { blocker: account.blocker } : {}),
  }));
  return [...others, ...sameProvider];
}

/** The limit card's other answer: wait, then carry on with the same harness and account. */
export function waitOption(provider: ProviderId): ChoiceOption {
  return {
    id: "wait",
    label: `Continue on ${harnessLabel(provider)} later`,
    provider,
    schedule: true,
    detail: "Same account and conversation, at a time you set",
  };
}

/**
 * When a spent plan has room again: the latest reset among the windows that
 * are used up, since every one of them has to have room. Null when unknown.
 */
export function limitReset(windows: readonly { usedPercent: number; resetsAt: string | null }[], now = Date.now()): string | null {
  const resets = windows.filter((w) => w.usedPercent >= 99 && w.resetsAt && Date.parse(w.resetsAt) > now).map((w) => Date.parse(w.resetsAt!));
  return resets.length > 0 ? new Date(Math.max(...resets)).toISOString() : null;
}

/** Another account of the limited provider, for its limit card. */
export interface LimitAccount {
  id: string;
  label: string;
  /** Why it cannot be picked: limited too, signed out, the wrong context. */
  blocker?: string | null;
}

/**
 * Why an account cannot take over a session now, or null when it can.
 * `windows` is the account's own usage reading (`SubscriptionQuotaService`),
 * when there is one: an account spent elsewhere -- claude.ai, another
 * machine -- has hit no limit here, but its meter says so all the same.
 */
export function accountBlocker(
  account: { authStatus: string; limitedUntil: string | null; context: string },
  requiredContext: string | null | undefined,
  windows?: readonly { usedPercent: number; resetsAt: string | null }[] | null,
  now = Date.now(),
): string | null {
  if (requiredContext && account.context !== requiredContext) return `Tagged ${account.context}; this project needs a ${requiredContext} account`;
  if (account.limitedUntil) return `Limited until ${account.limitedUntil.slice(11, 16)} UTC`;
  if (account.authStatus !== "signed_in") return "Sign in to this account in Settings -> Harness";
  if (windows?.some((w) => w.usedPercent >= 99)) {
    const reset = limitReset(windows, now);
    return reset ? `Limited until ${reset.slice(11, 16)} UTC` : "Its usage limit is used up";
  }
  return null;
}

/** "Claude Code", "Codex", "Custom": a provider as the cards name it. */
export function harnessLabel(provider: ProviderId): string {
  return provider === "claude" ? "Claude Code" : provider === "codex" ? "Codex" : "Custom";
}
