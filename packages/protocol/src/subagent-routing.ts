import type { ProviderId } from "./events.js";
import { modelProfile } from "./model-profiles.js";
import { canTake, modelTokens, parseModelRequest, resolveHarness, type CatalogueModel, type Routing, type RoutingInput } from "./model-routing.js";

/**
 * Where a `ucch_agent` subagent runs, and on which model, when the server
 * has the choice -- no model named, or the named one's own subscription is
 * spent.
 *
 * - The person's subscriptions come first: Claude Code and Codex (and
 *   Antigravity for the models it lists). A named model runs on its own
 *   subscription while that is signed in and not at its limit; at its limit
 *   the other carries it, on the model nearest in strength. OpenRouter (billed
 *   to a key) only when the request names it, the named model is one no
 *   subscription offers, or no subscription can run it -- and then the
 *   runner asks the person first unless the request named it.
 * - With no model named, the model is sized to the task: a search or a
 *   mechanical edit gets a cheaper model, research and debugging the
 *   session's own or stronger.
 *
 * Pure, so the server routes with it and tests read it.
 */

/** How much model a subagent's task needs. */
export type SubagentEffort = "light" | "standard" | "deep";

export type Subscription = "claude" | "codex";

/** Root-cause, research, design and review work: the session's model or stronger. */
const DEEP =
  /\b(?:research\w*|investigat\w*|debug\w*|root[- ]cause|diagnos\w*|bugs?|crash\w*|regressions?|flak\w*|failing|architect\w*|design\w*|plan(?:s|ning)?|review\w*|audit\w*|security|vulnerab\w*|analy[sz]\w*|optimi[sz]\w*|performance|profil\w*|reason\w*|prove|evaluat\w*|compare|trade-?offs?|why)\b/i;
/** Finding things and following instructions to the letter: a cheaper model does it as well. */
const LIGHT =
  /\b(?:search\w*|find|finding|locate|look ?up|list|grep|where (?:is|are)|which files|collect|gather|inventory|count|rename\w*|follow(?:ing)? (?:the )?(?:instructions?|steps?|plan|pattern|conventions?)|apply|mechanical\w*|boilerplate|scaffold\w*|format\w*|copy|move|translate|summari[sz]\w*|update (?:the )?imports?|typos?|lint fix\w*)\b/i;

/** Carrying out work already decided: light, whatever the plan is about. */
const FOLLOW = /\b(?:follow(?:ing)?|apply(?:ing)?|execut(?:e|ing)|implement(?:ing)?) (?:the |this |these |my )?(?:written |given |existing )?(?:instructions?|steps?|plan|checklist|recipe)\b/i;

/** The task's size, from what it is called first and what it says second. */
export function subagentEffort(description: string, task: string): SubagentEffort {
  const head = task.slice(0, 800);
  if (FOLLOW.test(description)) return "light";
  if (DEEP.test(description)) return "deep";
  if (LIGHT.test(description)) return "light";
  if (DEEP.test(head)) return "deep";
  if (LIGHT.test(head)) return "light";
  return "standard";
}

/** Whether the request asks for OpenRouter (or AnonRouter) by name. */
export function wantsOpenRouter(...texts: (string | undefined | null)[]): boolean {
  return texts.some((text) => !!text && /\b(?:open|anon)[ -]?router\b/i.test(text));
}

const VENDOR: Record<Subscription, string> = { claude: "anthropic", codex: "openai" };
const LABEL: Record<Subscription, string> = { claude: "Claude Code", codex: "Codex" };

export function otherSubscription(provider: Subscription): Subscription {
  return provider === "claude" ? "codex" : "claude";
}

export function isSubscription(provider: ProviderId | string): provider is Subscription {
  return provider === "claude" || provider === "codex";
}

/** Codex's cheap model: one it lists named "sol", else a mini; null (its default) when it lists none. */
function codexCheap(models: readonly CatalogueModel[] | undefined): string | null {
  if (!models?.length) return null;
  const sol = models.find((model) => modelTokens(model.id).includes("sol"));
  if (sol) return sol.id;
  return models.find((model) => modelProfile(model.id).family === "gpt-small" && /mini/i.test(model.id))?.id ?? null;
}

/**
 * The model a subscription harness runs a subagent on, for an effort and the
 * model it would otherwise have (`base`: the parent's, or the one named;
 * null for the harness's default). Null: the harness's default model, its
 * frontier one. Never Fable by itself: it is billed outside the plan.
 */
export function subagentModel(
  target: Subscription,
  effort: SubagentEffort,
  base: string | null,
  models?: readonly CatalogueModel[],
): string | null {
  const profile = base ? modelProfile(base) : null;
  const same = !!profile && profile.vendor === VENDOR[target];
  const cheap = target === "claude" ? "sonnet" : codexCheap(models);
  const frontier = target === "claude" ? "opus" : null;
  if (effort === "light") {
    // Already a cheap one: kept.
    if (same && profile.tier >= 2 && profile.family !== "fable") return base;
    return cheap;
  }
  if (effort === "deep") return same && profile.tier === 1 ? base : frontier;
  if (same) return base;
  if (!profile) return null;
  // Across vendors: as strong as the one it stands in for.
  if (profile.tier === 1) return frontier;
  if (profile.tier === 2) return target === "claude" ? "sonnet" : null;
  return cheap ?? (target === "claude" ? "sonnet" : null);
}

export interface SubagentRouteInput extends RoutingInput {
  description: string;
  task: string;
  /** In place of sizing the task: a server-run reviewer keeps its author's model. */
  effort?: SubagentEffort;
}

export type SubagentRouting = Routing & { effort: SubagentEffort };

function usableNow(input: RoutingInput, provider: ProviderId): boolean {
  return input.harnesses.some((h) => h.provider === provider && h.usable && (h.usedPercent === undefined || h.usedPercent <= 90));
}

function whyNot(input: RoutingInput, provider: Subscription): string {
  const harness = input.harnesses.find((h) => h.provider === provider);
  if (!harness) return `${LABEL[provider]} is not available`;
  if (harness.usedPercent !== undefined && harness.usedPercent > 90) return `${LABEL[provider]} is at ${harness.usedPercent}% of its plan`;
  return harness.blocker ?? `${LABEL[provider]} is unavailable`;
}

/** A subscription's turn of the subagent, on the model `subagentModel` picks. */
function onSubscription(target: Subscription, model: string | null, effort: SubagentEffort, why: string): SubagentRouting {
  return {
    ok: true,
    provider: target,
    model,
    via: target === "claude" ? "claude-cli" : "codex-cli",
    label: `${model ?? "default model"} on ${LABEL[target]} (${why})`,
    effort,
  };
}

/** Routes a subagent; `model` is what the call named, if anything. */
export function routeSubagent(model: string | undefined, input: SubagentRouteInput): SubagentRouting {
  const effort = input.effort ?? subagentEffort(input.description, input.task);
  // "via OpenRouter" says where, not which model.
  const named = model?.replace(/\b(?:(?:via|on|through|using|with) )?(?:open|anon)[ -]?router\b/gi, " ").replace(/\s+/g, " ").trim();
  const models = (provider: Subscription) => input.harnesses.find((h) => h.provider === provider)?.models;
  if (named) {
    const parsed = parseModelRequest(named);
    // OpenRouter named as the model's place ("opus via openrouter"): as asked.
    // Named only in the task, it is allowed as a fallback, not taken first.
    if (wantsOpenRouter(model) && parsed.family !== "other") {
      const routed = resolveHarness(named, { ...input, harnesses: input.harnesses.map((h) => (isSubscription(h.provider) ? { ...h, usable: false } : h)) });
      return { ...routed, effort };
    }
    const own: Subscription | null = parsed.family === "claude" ? "claude" : parsed.family === "openai" ? "codex" : null;
    if (own && !canTake(input, own)) {
      const other = otherSubscription(own);
      if (canTake(input, other)) {
        return onSubscription(other, subagentModel(other, "standard", parsed.cliModel, models(other)), effort, `${whyNot(input, own)}; the other subscription carries it`);
      }
    }
    return { ...resolveHarness(named, input), effort };
  }

  const parent = input.parent;
  const order: Subscription[] = isSubscription(parent.provider) ? [parent.provider, otherSubscription(parent.provider)] : ["claude", "codex"];
  const first = order[0]!;
  for (const target of order) {
    if (!usableNow(input, target)) continue;
    const why =
      target !== first
        ? `${whyNot(input, first)}; the other subscription carries it`
        : target === parent.provider
          ? effort === "standard" ? "same as the session" : `${effort} task`
          : "subscription first";
    return onSubscription(target, subagentModel(target, effort, parent.model, models(target)), effort, why);
  }
  // Every subscription is over the threshold: the session's own still takes
  // it while it is not at its limit, before a key is billed.
  for (const target of order) {
    if (!canTake(input, target)) continue;
    return onSubscription(target, subagentModel(target, effort, parent.model, models(target)), effort, target === parent.provider ? `${whyNot(input, target)}; the session's own harness, still running` : `${whyNot(input, target)}; not at its limit`);
  }
  // No subscription can run it now.
  if (!isSubscription(parent.provider)) return { ...resolveHarness(undefined, input), effort };
  if (parent.model && usableNow(input, input.customProvider)) {
    const routed = resolveHarness(parent.model, input);
    if (routed.ok) return { ...routed, label: `${routed.label}; no subscription harness can run it now`, effort };
  }
  // Nothing better: the session's own, whose limit then asks the person.
  return { ...resolveHarness(undefined, input), effort };
}

/** Words that mark a call as a second try at the same work, not new work. */
const REDO = /\b(?:clone[ds]?|copy|duplicate|retry|again|re-?run|redo|continued?|carry on|take over|v\d+|\(\d+\)|#\d+)\b/gi;

const STOP = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "where", "what", "when", "then", "other", "left", "off", "its", "are", "was", "you", "your"]);

function words(text: string): Set<string> {
  return new Set(modelTokens(text.replace(REDO, " ")).filter((token) => (token.length > 2 || /^\d+$/.test(token)) && !STOP.has(token)));
}

function shared(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const word of a) if (b.has(word)) n += 1;
  return n;
}

/** Shared words over all words (Jaccard). */
function overlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const n = shared(a, b);
  return n / (a.size + b.size - n);
}

/**
 * Whether two `ucch_agent` calls are for the same work: the same task, or
 * the same name (less "clone", "retry", ...) with mostly the same task.
 * The same task on two different named models is two pieces of work (a
 * comparison), not a duplicate.
 */
export function sameSubagentWork(
  a: { description: string; task: string; model?: string | undefined },
  b: { description: string; task: string; model?: string | undefined },
): boolean {
  const ma = a.model?.trim().toLowerCase();
  const mb = b.model?.trim().toLowerCase();
  if (ma && mb && ma !== mb) return false;
  const ta = a.task.trim().replace(/\s+/g, " ");
  const tb = b.task.trim().replace(/\s+/g, " ");
  if (ta && ta === tb) return true;
  const wa = words(a.task);
  const wb = words(b.task);
  const taskOverlap = overlap(wa, wb);
  if (taskOverlap >= 0.85) return true;
  // One task restated inside the other, with a line added ("carry on from ...").
  const smaller = Math.min(wa.size, wb.size);
  if (smaller >= 6 && shared(wa, wb) / smaller >= 0.9) return true;
  // The same name, or one name inside the other ("Plan 2" and "Plan 2 · delivery").
  const da = words(a.description);
  const db = words(b.description);
  const [few, many] = da.size <= db.size ? [da, db] : [db, da];
  return few.size > 0 && shared(few, many) === few.size && taskOverlap >= 0.5;
}
