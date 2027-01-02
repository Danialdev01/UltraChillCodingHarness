import { deviceModels, nativeRouter } from "./native-router.js";
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { routeOf } from "@ucch/workspace-fs";
import { readdir, rm } from "@ucch/workspace-fs/fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { modelKeys, users, type Database } from "@ucch/db";
import { ensureCli } from "./native-tools.js";
import type { CliProviderId, ProviderId, ReasoningEffort } from "@ucch/protocol";
import {
  antigravityEnv,
  antigravitySignedIn,
  startAntigravityLogin,
  type AntigravityLogin,
  isOmpCredentialEnv,
  ompGuardHookSource,
  PROVIDER_LABELS,
  type AgentProvider,
  type CliProviders,
  type ProcessHost,
  type ProviderHealth,
  type RunContext,
} from "@ucch/providers";
import type { Config } from "./config.js";
import { antigravityPilot, cliProvidersEnabled, type AntigravityPilot } from "./config.js";
import { isDefaultProfile, profileKey, type ProfileRef } from "./profile-ref.js";
import { AntigravityQuotaTracker, SubscriptionQuotaService, type AntigravityRefresh, type SessionQuota } from "./quotas.js";

export { isDefaultProfile, profileKey, type ProfileRef };
import { terminalEnv } from "./terminals.js";
import { refreshHostPath } from "./host-path.js";

/**
 * Everything the CLI providers need from the server and must not reach for
 * themselves: the credential directories, the environment a run gets, the
 * account's stored token, and the answer to "can this person use this
 * provider right now".
 *
 * The rules from the spec, in code rather than in prose:
 *
 * - Credential directories are per **subject** (a user), never per
 *   project: two projects share one person's login; two people never
 *   share one.
 * - `0700`, and the server never reads what is in them. Its job is to name
 *   the directory, not to parse it.
 * - The server never reads, copies or forwards what a CLI's sign-in wrote,
 *   and never holds a Claude token of its own: a login happens only in the
 *   CLI's own flow, in a terminal (Claude Code legal and compliance). Usage
 *   is asked of the CLI too (`quotas.ts`).
 */

/** A probe is cached this long per user, so the settings page is cheap to refresh. */
const HEALTH_TTL_MS = 30_000;

/**
 * The subject's OMP settings, below every run's overlay. Only what must hold
 * for every turn: a process started without `--resume` is a new session,
 * never "the most recent one in this directory", which would be another
 * thread's.
 */
const OMP_AGENT_CONFIG = "# Managed by UCCH; rewritten when it differs.\nautoResume: false\n";

/** Worker output an OMP turn keeps per subagent (solution §3.3). */
const OMP_TASK_MAX_OUTPUT_BYTES = "65536";

/** Writes `content` to `path` unless it already holds exactly that. */
function writeIfChanged(path: string, content: string): void {
  if (existsSync(path) && readFileSync(path, "utf8") === content) return;
  writeFileSync(path, content, { mode: 0o600 });
}

export type LoginProgram = "claude-login" | "codex-login";

/**
 * Where the Antigravity pilot stands for one person (plan11): each state
 * wants different words and a different action on the settings page.
 */
export type AntigravityAvailability =
  | "ready"
  | "signed_out"
  | "missing_binary"
  | "incompatible"
  | "unavailable_node"
  /** The pilot is off for this person; only a server admin is told so, with why. */
  | "not_configured";

export interface ProviderCard extends ProviderHealth {
  modelsAuthoritative?: boolean;
  /** Antigravity only: why it can or cannot run. */
  availability?: AntigravityAvailability;
  id: ProviderId;
  label: string;
  /** False when the server refuses this provider outright, whatever its health. */
  enabled: boolean;
  models: readonly { id: string; name: string; efforts?: readonly ReasoningEffort[] }[];
}

interface Cached {
  at: number;
  cards: Record<ProviderId, ProviderCard>;
}

const ANTIGRAVITY_OFF: ProviderCard = { id: "antigravity", label: PROVIDER_LABELS.antigravity, installed: false, authenticated: false, authMode: "none", enabled: false, models: [] };

/** A probe under way: who is signed in to what comes before the lists of models, which take longer. */
interface Probe {
  signIns: Promise<Record<ProviderId, ProviderCard>>;
  cards: Promise<Record<ProviderId, ProviderCard>>;
}

export class ProviderService {
  readonly #cache = new Map<string, Cached>();
  /** A probe under way, per subject: concurrent asks share it. */
  readonly #inflight = new Map<string, Probe>();
  /** Bumped when probes are dropped, so one started before is not cached after. */
  #generation = 0;
  /** A named (non-Default) account's probe, by `profileKey`. */
  readonly #profileCache = new Map<string, { at: number; card: ProviderCard }>();
  /** Told when a subject's sign-ins may have changed. */
  onInvalidated: ((userId: string) => void) | null = null;
  /** Each subject's plan usage, as its CLIs report it. */
  readonly quotas = new SubscriptionQuotaService({
    rateLimits: async (subject, id, profile) => {
      const provider = this.providers[id];
      if (!provider?.rateLimits) throw new Error(`${PROVIDER_LABELS[id]} cannot report its usage`);
      const { ctx } = await this.resolve(subject, id, profile ? { profile } : {});
      return provider.rateLimits(ctx(this.config.WORKSPACE_ROOT));
    },
    signedIn: async (subject, id, profile) => {
      const card = isDefaultProfile(id, profile)
        ? (await this.health(subject))[id]
        : await this.profileHealth(subject, id, profile!);
      return card.authenticated && card.authMode !== "api-key";
    },
    hasRoom: (subject, id, profile) => this.onRoom?.(subject, id, profile),
  });
  /** Told when an account's CLI says it has room, so a limit kept on the account is lifted. */
  onRoom?: (subject: string, id: "claude" | "codex", profile?: ProfileRef | null) => void;

  /** The Antigravity pilot's settings, read once: changing them takes a restart. */
  readonly antigravity: AntigravityPilot;

  /** The Antigravity indicator's readings (plan11), each the pilot profile's own. */
  readonly antigravityQuotas = new AntigravityQuotaTracker({
    usage: async (scope, signal) => {
      const provider = this.providers.antigravity;
      if (!provider) throw new Error("Antigravity is not available on this server.");
      const { ctx } = await this.resolve(scope.subject, "antigravity");
      return provider.usage(ctx(join(this.ensureCredsDir(scope.subject, "antigravity"), "discovery")), signal);
    },
    state: async (scope) => {
      const provider = this.providers.antigravity;
      if (!provider || !this.antigravityEligible(scope.subject)) return "off";
      const { ctx } = await this.resolve(scope.subject, "antigravity");
      const dir = this.ensureCredsDir(scope.subject, "antigravity");
      const install = await provider.install(ctx(join(dir, "discovery")));
      return `${antigravitySignedIn(dir) ? "in" : "out"}:${install.state === "ready" ? install.version : install.state}`;
    },
  });

  constructor(
    private readonly db: Database,
    private readonly config: Config,
    private readonly host: ProcessHost,
    private readonly providers: CliProviders,
    /**
     * The folder to put first on PATH for a run in `cwd`: the project's
     * runtime versions (runtimes/manager.ts `pathFor`), so a CLI agent's
     * `php` is the one the project's terminal runs.
     */
    private readonly runtimePath?: (cwd: string) => string | null,
    /** The project's other variables for a run in `cwd`: package caches, framework settings (plan3 §2.6). */
    private readonly runtimeEnv?: (cwd: string, threadId?: string) => Record<string, string> | null,
  ) {
    this.antigravity = antigravityPilot(config);
  }

  /**
   * Whether `subject` may use Antigravity at all: the pilot is configured,
   * its provider exists, the CLI providers are on, and `subject` is the one
   * configured user, never anyone else.
   * Checked on discovery, login, every turn and every resume.
   */
  antigravityEligible(subject: string): boolean {
    return (
      this.antigravity.enabled &&
      Boolean(this.providers.antigravity) &&
      cliProvidersEnabled(this.config) &&
      subject.toLowerCase() === this.antigravity.userId
    );
  }

  /**
   * The pilot profile's quota reading (plan11): `cached` at once, or after
   * the ask `mode` allows. Only ever the pilot user's; anyone else is told
   * nothing.
   */
  async antigravityQuota(subject: string, profile: ProfileRef, mode: AntigravityRefresh): Promise<SessionQuota> {
    if (!this.antigravityEligible(subject)) throw new Error("Antigravity is not available to this account.");
    return this.antigravityQuotas.read({ subject, profileId: profile.id, node: "local" }, mode);
  }

  /**
   * The pilot's sign-in changed (a login finished): every cached probe,
   * model list and quota reading of the subject is from before it.
   */
  antigravityChanged(subject: string): void {
    if (this.antigravityEligible(subject)) this.providers.antigravity?.forget(this.credsDir(subject, "antigravity"));
    this.invalidate(subject, "antigravity");
  }

  /** `agy acp --login` in the pilot profile's state directory (`antigravity-auth.ts`). */
  async antigravityLogin(subject: string, timeoutMs: number): Promise<AntigravityLogin> {
    const provider = this.providers.antigravity;
    if (!provider || !this.antigravityEligible(subject)) throw new Error("Antigravity is not available to this account.");
    const { ctx } = await this.resolve(subject, "antigravity");
    return startAntigravityLogin(provider.bin, ctx(join(this.ensureCredsDir(subject, "antigravity"), "discovery")), { timeoutMs });
  }

  /**
   * Whether `cwd` is on this server, where the pilot's executable and its
   * login are. A workspace on another execution node cannot run it: its
   * login is never synchronised there (`credential-vault.ts`).
   */
  async antigravityNode(cwd: string): Promise<"local" | "unavailable"> {
    const target = await routeOf(cwd).catch(() => "error" as const);
    return target === null ? "local" : "unavailable";
  }

  /**
   * The provider object, or null for the native loop, for anything unknown,
   * and for `omp` until its provider is registered.
   */
  provider(id: ProviderId): AgentProvider | null {
    return id === "native" ? null : (this.providers[id] ?? null);
  }

  /**
   * A CLI's login folder: the subject's, and inside it the named account's
   * (`profile`) or the Default one. OMP has no accounts, only the one
   * folder, billed to an API key.
   */
  /** Where every login folder lives: `CREDS_ROOT`. */

  get credsRoot(): string {
    return this.config.CREDS_ROOT;
  }

  credsDir(userId: string, id: CliProviderId, profile?: ProfileRef | null): string {
    return join(this.config.CREDS_ROOT, userId, id === "omp" || !profile ? id : profile.dirName);
  }

  /**
   * Makes the credential directory, `0700`, owned by whoever the server runs
   * as -- which, until there is a container, is who the CLI runs as too.
   *
   * Synchronous because `TerminalReactor.#open` is: a login terminal must
   * exist before the first keystroke arrives, and this is one local mkdir.
   */
  ensureCredsDir(userId: string, id: CliProviderId, profile?: ProfileRef | null): string {
    const dir = this.credsDir(userId, id, profile);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (id === "antigravity") {
      // The CLI's own state: its login, settings and sessions. Under
      // CREDS_ROOT like every login, outside every workspace, and never in
      // credential synchronisation (`credential-vault.ts` refuses it).
      if (!this.antigravityEligible(userId)) throw new Error("Antigravity is not available to this account.");
      for (const sub of ["antigravity-acp", "discovery"]) mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 });
      return dir;
    }
    removeSeededSkill(join(dir, ...(id === "omp" ? ["agent"] : []), "skills", "modern-web-guidance"));
    if (id === "codex") {
      // The default `auto` store tries the OS keyring first, and a server
      // process has none; without this the login succeeds and vanishes.
      const config = join(dir, "config.toml");
      if (!existsSync(config)) {
        writeFileSync(config, 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
      }
    }
    if (id === "omp") {
      // `agent/` is PI_CODING_AGENT_DIR: OMP's settings and any login.
      // Sessions, per-turn overlays and isolated workers' worktrees each
      // get their own directory beside it.
      for (const sub of ["agent", "sessions", "run", "wt"]) mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 });
      writeIfChanged(join(dir, "agent", "config.yml"), OMP_AGENT_CONFIG);
      // Loaded with `--hook`, the one hook path `--no-extensions` leaves
      // open. Refreshed whenever the server ships a different one.
      writeIfChanged(this.ompGuardHook(userId), ompGuardHookSource());
    }
    return dir;
  }

  /** Where the subject's copy of the OMP guard hook lives (`--hook`). */
  ompGuardHook(userId: string): string {
    return join(this.credsDir(userId, "omp"), "agent", "ucch-guard.ts");
  }

  /** Where the subject's per-turn OMP overlays are written (`omp-overlay.ts`). */
  ompRunDir(userId: string): string {
    return join(this.ensureCredsDir(userId, "omp"), "run");
  }

  /** The subject's `PI_CODING_AGENT_DIR`: what the OMP bridge's calls run with too. */
  ompAgentDir(userId: string): string {
    return join(this.ensureCredsDir(userId, "omp"), "agent");
  }

  /**
   * Where a Claude Code or Codex turn's own files are written -- the MCP
   * config that offers the OMP bridge (`omp-bridge-config.ts`) -- made
   * `0700` on first use, beside the CLI's login.
   */
  cliRunDir(userId: string, id: "claude" | "codex", profile?: ProfileRef | null): string {
    const dir = join(this.ensureCredsDir(userId, id, profile), "run");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /**
   * A project's mnemopi bank under the subject (`mnemopi.dbPath`, solution
   * §7.1), its directory made `0700` on first use. One file per project:
   * its threads' worktrees share it, and another project never reads it.
   */
  ompMemoryDb(userId: string, projectId: string): string {
    const dir = join(this.ensureCredsDir(userId, "omp"), "memories", projectId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return join(dir, "mnemopi.db");
  }

  /**
   * A project's OMP sessions under the subject (`--session-dir`), made
   * `0700` on first use. Per project, so `--resume` only ever finds a
   * session of the project it runs in.
   */
  ompSessionDir(userId: string, projectId: string): string {
    const dir = join(this.ensureCredsDir(userId, "omp"), "sessions", projectId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /**
   * The environment a provider process gets.
   *
   * The operator's own, minus the harness's secrets (`terminalEnv`), which
   * is what makes the CLI resolve through a version manager the way it does
   * in the terminal. Then the one variable that relocates the CLI's config.
   * `terminalEnv` already strips every
   * `*_API_KEY`, which is the assertion the spec asks for: nothing here can
   * put a run onto API billing.
   *
   * OMP is billed to the workspace's OpenRouter key, which it is handed
   * here, and nothing else: every other variable it would read as a
   * credential is dropped, including the ones `terminalEnv` lets through
   * because they are not named like secrets (`AWS_ACCESS_KEY_ID`). Its
   * guard hook reads the turn's preset from `UCCH_OMP_PRESET`, which is
   * this turn's or absent -- never one the server itself was started with.
   */
  providerEnv(
    userId: string,
    id: CliProviderId,
    options: { openrouterKey?: string; ompPreset?: string; profile?: ProfileRef | null } = {},
  ): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(terminalEnv())) if (value !== undefined) env[name] = value;
    // Not a terminal: no colour, no progress bars, and the CLIs treat CI as
    // "nobody is here to answer a prompt".
    env.TERM = "dumb";
    env.CI = "1";
    // A token the server was started with would sign every run in as
    // whoever minted it; a login is only ever the CLI's own.
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    const dir = this.ensureCredsDir(userId, id, options.profile);
    if (id === "claude") {
      env.CLAUDE_CONFIG_DIR = dir;
    } else if (id === "codex") {
      env.CODEX_HOME = dir;
    } else if (id === "antigravity") {
      return antigravityEnv(env, dir);
    } else {
      for (const name of Object.keys(env)) if (isOmpCredentialEnv(name)) delete env[name];
      env.PI_CODING_AGENT_DIR = join(dir, "agent");
      env.OMP_WORKTREE_DIR = join(dir, "wt");
      env.OMP_SKIP_SETUP = "1";
      env.PI_TASK_MAX_OUTPUT_BYTES = OMP_TASK_MAX_OUTPUT_BYTES;
      if (options.openrouterKey) env.OPENROUTER_API_KEY = options.openrouterKey;
      delete env.UCCH_OMP_PRESET;
      if (options.ompPreset) env.UCCH_OMP_PRESET = options.ompPreset;
    }
    return env;
  }

  /** The env a login terminal runs the CLI's own sign-in flow under. */
  loginEnv(userId: string, program: LoginProgram, profile?: ProfileRef | null): Record<string, string> {
    const id: CliProviderId = program === "claude-login" ? "claude" : "codex";
    const env = this.providerEnv(userId, id, profile ? { profile } : {});
    // A real terminal after all: the login flow draws a prompt.
    env.TERM = "xterm-256color";
    delete env.CI;
    return env;
  }

  /**
   * What a provider run needs: the provider, and a context for a workspace.
   * `openrouterKey` and `ompPreset` are an OMP run's -- the key decrypted by
   * the caller for this one run; the CLIs never get either.
   */
  async resolve(
    userId: string,
    id: CliProviderId,
    options: { openrouterKey?: string; ompPreset?: string; profile?: ProfileRef | null; launchCwd?: string } = {},
  ): Promise<{ provider: AgentProvider; ctx: (cwd: string, scope?: { threadId?: string }) => RunContext }> {
    const provider = this.providers[id];
    if (!provider) throw new Error(`The ${id} provider is not available on this server.`);
    if (id === "antigravity" && !this.antigravityEligible(userId)) throw new Error("Antigravity is not available to this account.");
    if (options.launchCwd && this.config.UCCH_NATIVE && (id === "codex" || id === "claude") &&
        (id === "codex" ? this.config.CODEX_BIN : this.config.CLAUDE_BIN) === id) {
      await ensureCli(id, this.config.WORKSPACE_ROOT, options.launchCwd);
    }
    const env = this.providerEnv(userId, id, {
      ...(id !== "omp" && options.profile ? { profile: options.profile } : {}),
      ...(id === "omp" && options.openrouterKey ? { openrouterKey: options.openrouterKey } : {}),
      ...(id === "omp" && options.ompPreset ? { ompPreset: options.ompPreset } : {}),
    });
    return {
      provider,
      ctx: (cwd, scope) => {
        const prefix = this.runtimePath?.(cwd);
        // Under the provider's own: a project cannot point a CLI's HOME or keys elsewhere.
        // The session, when given, is what the Docker gateway labels its containers with.
        const base = { ...(this.runtimeEnv?.(cwd, scope?.threadId) ?? {}), ...env };
        return { cwd, env: prefix ? { ...base, PATH: prependPath(prefix, env.PATH) } : base, host: this.host };
      },
    };
  }

  /** The three cards the settings page shows. Cached briefly per user. */
  async health(userId: string, options: { fresh?: boolean } = {}): Promise<Record<ProviderId, ProviderCard>> {
    const cached = this.#cache.get(userId);
    if (cached && !options.fresh && Date.now() - cached.at < HEALTH_TTL_MS) return cached.cards;
    return this.#probe(userId, options.fresh === true).cards;
  }

  /**
   * The cards for a send: the last probe however old, refreshed behind it
   * when stale, so a message never waits on half a dozen CLI starts. Only a
   * subject never probed (or just invalidated: a login, a sign-out) waits.
   * A sign-in that lapsed outside the app still fails the turn, in the
   * CLI's own words.
   *
   * `signInsOnly`, for who asks only which harnesses can be used: the wait
   * is then for the sign-ins, and not for the CLIs' model lists and
   * Antigravity, which one that hangs holds back for 20 s.
   */
  async cards(userId: string, options: { signInsOnly?: boolean } = {}): Promise<Record<ProviderId, ProviderCard>> {
    const cached = this.#cache.get(userId);
    if (!cached) {
      const probe = this.#probe(userId, false);
      return options.signInsOnly ? probe.signIns : probe.cards;
    }
    if (Date.now() - cached.at >= HEALTH_TTL_MS) void this.#probe(userId, false).cards.catch(() => {});
    return cached.cards;
  }

  /** Starts a probe for `cards`, warming the cache ahead of a send. */
  warm(userId: string): void {
    if (this.#cache.has(userId) || this.#inflight.has(userId)) return;
    void this.#probe(userId, false).cards.catch(() => {});
  }

  /** One probe per subject at a time; one invalidated meanwhile is not cached. */
  #probe(userId: string, fresh: boolean): Probe {
    const running = this.#inflight.get(userId);
    if (running && !fresh) return running;
    const generation = this.#generation;
    const { signIns, cards } = this.#probeCards(userId);
    const run: Probe = {
      signIns,
      cards: cards
        .then((cards) => {
          if (this.#generation === generation) this.#cache.set(userId, { at: Date.now(), cards });
          return cards;
        })
        .finally(() => {
          if (this.#inflight.get(userId) === run) this.#inflight.delete(userId);
        }),
    };
    // Whoever asked for the cards alone hears a failure there.
    signIns.catch(() => {});
    this.#inflight.set(userId, run);
    return run;
  }

  #probeCards(userId: string): Probe {
    const keys = nativeRouter
      ? deviceModels().then(data => data.defaultKey || data.keys.length > 0, () => false)
      : this.#storedKeys(userId).then(row => Boolean(row?.openrouter || row?.named));

    type Found = ProviderHealth & { models?: AgentProvider["models"] };
    const probe = (id: CliProviderId): { health: Promise<ProviderHealth>; listed: Promise<Found> } => {
      const found = (async () => {
        const { provider, ctx } = await this.resolve(userId, id);
        const context = ctx(this.config.WORKSPACE_ROOT);
        return { provider, context, health: await provider.probe(context) };
      })();
      const failed = (error: unknown): ProviderHealth => ({
        installed: false,
        authenticated: false,
        authMode: "none",
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        health: found.then(({ health }) => health, failed),
        listed: found.then(async ({ provider, context, health }): Promise<Found> => {
          if (!health.installed || !health.authenticated || !provider.listModels) return health;
          try {
            return { ...health, models: await provider.listModels(context) };
          } catch {
            return { ...health, warnings: [...(health.warnings ?? []), "Could not refresh the model catalogue; showing fallback models."] };
          }
        }, failed),
      };
    };
    const claude = probe("claude");
    const codex = probe("codex");
    return {
      signIns: Promise.all([claude.health, codex.health, keys]).then(([claude, codex, hasKeys]) => this.#cardsOf(claude, codex, ANTIGRAVITY_OFF, hasKeys)),
      cards: Promise.all([claude.listed, codex.listed, this.#antigravityCard(userId), keys]).then((found) => this.#cardsOf(...found)),
    };
  }

  #cardsOf(
    claude: ProviderHealth & { models?: AgentProvider["models"] },
    codex: ProviderHealth & { models?: AgentProvider["models"] },
    antigravity: ProviderCard,
    hasKeys: boolean,
  ): Record<ProviderId, ProviderCard> {
    const enabled = cliProvidersEnabled(this.config);
    return {
      native: {
        id: "native",
        label: PROVIDER_LABELS.native,
        installed: true,
        // The default OpenRouter key, or any named key the composer can pick.
        authenticated: hasKeys,
        authMode: hasKeys ? "api-key" : "none",
        enabled: true,
        models: [],
      },
      claude: {
        id: "claude",
        label: PROVIDER_LABELS.claude,
        ...claude,
        enabled,
        models: claude.models ?? this.providers.claude.models,
        modelsAuthoritative: claude.models !== undefined,
      },
      codex: {
        id: "codex",
        label: PROVIDER_LABELS.codex,
        ...codex,
        enabled,
        models: codex.models ?? this.providers.codex.models,
        modelsAuthoritative: codex.models !== undefined,
      },
      // A turn that names `omp` runs on it, but the card stays off until the
      // settings page has an OMP card to show (OMP plan, OM8.1).
      omp: {
        id: "omp",
        label: PROVIDER_LABELS.omp,
        installed: false,
        authenticated: false,
        authMode: "none",
        enabled: false,
        models: [],
      },
      antigravity,
    };
  }

  /**
   * The Antigravity card. For anyone but the pilot user it says nothing at
   * all -- not installed, not enabled, no error -- and the routes drop it
   * (`visibleCards`), so a second account cannot tell it exists.
   */
  async #antigravityCard(subject: string): Promise<ProviderCard> {
    const off = ANTIGRAVITY_OFF;
    const provider = this.providers.antigravity;
    if (!provider || !this.antigravityEligible(subject)) return off;
    try {
      const { ctx } = await this.resolve(subject, "antigravity");
      const dir = this.ensureCredsDir(subject, "antigravity");
      const context = ctx(join(dir, "discovery"));
      const install = await provider.install(context, true);
      if (install.state !== "ready") {
        return {
          ...off,
          enabled: true,
          error: install.error,
          ...(install.state === "incompatible" && install.version ? { version: install.version } : {}),
          availability: install.state === "missing" ? "missing_binary" : "incompatible",
        };
      }
      const health = await provider.probe(context);
      const card: ProviderCard = { ...off, ...health, id: "antigravity", label: PROVIDER_LABELS.antigravity, enabled: true, availability: health.authenticated ? "ready" : "signed_out" };
      if (!health.authenticated) return card;
      try {
        return { ...card, models: await provider.listModels(context), modelsAuthoritative: true };
      } catch (error) {
        return { ...card, warnings: [...(card.warnings ?? []), `Could not read the account's models: ${error instanceof Error ? error.message : String(error)}`] };
      }
    } catch (error) {
      return { ...off, enabled: true, availability: "missing_binary", error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * The cards a subject may see: Antigravity's only for the pilot user.
   * Every route that returns cards passes them through this.
   */
  visibleCards(
    subject: string,
    cards: Record<ProviderId, ProviderCard>,
    options: { admin?: boolean } = {},
  ): Partial<Record<ProviderId, ProviderCard>> {
    if (this.antigravityEligible(subject)) return cards;
    const { antigravity: _hidden, ...rest } = cards;
    // A server admin sees the pilot is there and why it is off, so it can
    // be set up from the settings page; nobody else learns it exists.
    if (options.admin) {
      return {
        ...rest,
        antigravity: {
          id: "antigravity",
          label: PROVIDER_LABELS.antigravity,
          installed: false,
          authenticated: false,
          authMode: "none",
          enabled: false,
          models: [],
          availability: "not_configured",
          error: `${this.antigravityOffReason(subject)} Your user id is ${subject}.`,
        },
      };
    }
    return rest;
  }

  /** Why `subject` cannot use the pilot, in the operator's terms. */
  antigravityOffReason(subject: string): string {
    if (!this.antigravity.enabled) return `${this.antigravity.reason}.`;
    if (!this.providers.antigravity) return "The Antigravity provider is not registered on this server.";
    if (!cliProvidersEnabled(this.config)) return "CLI providers are disabled on this server (AGENT_ALLOW_HOST_SHELL).";
    return "ANTIGRAVITY_PILOT_USER_ID names another user; set it to your own user id.";
  }

  /**
   * One named account's card: the CLI's own status check, in that
   * account's folder. The Default account's is `health`'s.
   */
  async profileHealth(
    subject: string,
    id: "claude" | "codex" | "antigravity",
    profile: ProfileRef,
    options: { fresh?: boolean } = {},
  ): Promise<ProviderCard> {
    if (isDefaultProfile(id, profile)) return (await this.health(subject, options))[id];
    const key = profileKey(subject, id, profile);
    const cached = this.#profileCache.get(key);
    if (cached && !options.fresh && Date.now() - cached.at < HEALTH_TTL_MS) return cached.card;
    let health: ProviderHealth;
    try {
      const { provider, ctx } = await this.resolve(subject, id, { profile });
      health = await provider.probe(ctx(this.config.WORKSPACE_ROOT));
    } catch (error) {
      health = { installed: false, authenticated: false, authMode: "none", error: error instanceof Error ? error.message : String(error) };
    }
    const card: ProviderCard = {
      id,
      label: PROVIDER_LABELS[id],
      ...health,
      enabled: cliProvidersEnabled(this.config),
      models: this.providers[id]?.models ?? [],
    };
    this.#profileCache.set(key, { at: Date.now(), card });
    return card;
  }

  /** Brings PATH up to date. Replaced in tests, which must not spawn a shell. */
  refreshPath: () => Promise<unknown> = refreshHostPath;

  /**
   * Looks for the CLIs again from scratch: PATH re-read from a login shell,
   * then every cached probe dropped -- an install is the host's, not one
   * user's -- and this subject's cards probed fresh. How a Claude or Codex
   * installed after the server started is found without a restart.
   */
  async refresh(subject: string): Promise<Record<ProviderId, ProviderCard>> {
    await this.refreshPath();
    this.#generation++;
    this.#inflight.clear();
    this.#cache.clear();
    this.#profileCache.clear();
    return this.health(subject, { fresh: true });
  }

  /**
   * Forgets a probe: after a login, a sign-out or a token change. Every
   * account of the subject, unless one is named.
   */
  invalidate(userId: string, id?: CliProviderId, profile?: ProfileRef | null): void {
    this.onInvalidated?.(userId);
    if (id && profile && !isDefaultProfile(id, profile)) {
      const key = profileKey(userId, id, profile);
      this.#profileCache.delete(key);
      this.quotas.forget(key);
      if (id === "antigravity") this.antigravityQuotas.forget(userId);
      return;
    }
    this.#generation++;
    this.#inflight.delete(userId);
    this.#cache.delete(userId);
    for (const key of this.#profileCache.keys()) if (key.startsWith(`${userId}/`)) this.#profileCache.delete(key);
    this.quotas.forget(userId);
    // A sign-in or sign-out starts a new generation: an ask from before is discarded.
    if (!id || id === "antigravity") this.antigravityQuotas.forget(userId);
  }

  /**
   * Signs a provider out: the credential directory's contents go. The
   * directory itself stays, mode
   * intact, so the next login has somewhere to land.
   */
  async signOut(userId: string, id: CliProviderId, profile?: ProfileRef | null): Promise<void> {
    const dir = this.credsDir(userId, id, profile);
    if (id === "antigravity") this.providers.antigravity?.forget(dir);
    // Async, unlike `ensureCredsDir`: a CLI's credential folder can hold a
    // cache of thousands of files, and a recursive delete of that on the
    // event loop stalls every other request while it runs.
    const entries = await readdir(dir).catch(() => [] as string[]);
    await Promise.all(entries.map((entry) => rm(join(dir, entry), { recursive: true, force: true })));
    this.invalidate(userId, id, profile);
  }

  /** Deletes a named account's folder outright, login and all. */
  async removeProfileDir(userId: string, id: "claude" | "codex" | "antigravity", profile: ProfileRef): Promise<void> {
    if (isDefaultProfile(id, profile)) throw new Error("The Default account's folder is not removed; sign it out instead.");
    await rm(this.credsDir(userId, id, profile), { recursive: true, force: true });
    this.invalidate(userId, id, profile);
  }

  /** A person's stored OpenRouter key, and whether they have named keys. */
  async #storedKeys(subject: string): Promise<{ openrouter: string | null; named: boolean } | undefined> {
    const [row] = await this.db
      .select({ openrouter: users.openrouterKeyEncrypted })
      .from(users)
      .where(eq(users.id, subject))
      .limit(1);
    if (!row) return undefined;
    const named = await this.db.select({ keyId: modelKeys.id }).from(modelKeys).where(eq(modelKeys.userId, subject)).limit(1);
    return { ...row, named: Boolean(named[0]?.keyId) };
  }
}

/**
 * Takes back the Modern Web Guidance skill that servers up to December 2026
 * wrote into every login folder. Only that copy, known by the line UCCH put
 * in it: one the person installed themselves stays.
 */
function removeSeededSkill(dir: string): void {
  try {
    const file = join(dir, "SKILL.md");
    if (!readFileSync(file, "utf8").includes("installed locally and pinned by UCCH")) return;
    rmSync(file);
    rmdirSync(dir);
  } catch {
    // Not there, or the person keeps other files beside it.
  }
}

/** `dir` first on a PATH, which may be unset. */
export function prependPath(dir: string, path: string | undefined): string {
  return path ? `${dir}:${path}` : dir;
}
