import type { CliProviderId, ProviderId } from "@ucch/protocol";
import { ClaudeProvider } from "./claude.js";
import { CodexProvider, type CodexSandboxPolicy, type CodexTransport } from "./codex.js";
import { OmpProvider } from "./omp.js";
import { AntigravityProvider } from "./antigravity.js";
import type { AgentProvider } from "./types.js";

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  native: "Default",
  claude: "Claude Code",
  codex: "Codex",
  omp: "Default",
  antigravity: "Antigravity",
};

export function isCliProviderId(value: unknown): value is CliProviderId {
  return value === "claude" || value === "codex" || value === "omp" || value === "antigravity";
}

/**
 * The provider objects the server runs turns through. `omp` is optional
 * until its provider exists (OMP plan, OM2): where it is missing, an `omp`
 * thread finds no provider and its turn fails the way an unknown one does.
 */
export interface CliProviders {
  claude: AgentProvider;
  codex: AgentProvider;
  omp?: AgentProvider;
  /** Present only when the operator configured the Antigravity pilot (plan11). */
  antigravity?: AntigravityProvider;
}

export function createProviders(options: {
  claudeBin: string;
  codexBin: string;
  /** OMP's binary; absent, there is no OMP provider. */
  ompBin?: string;
  isRepo?: (cwd: string) => boolean;
  /** `CODEX_SANDBOX`; defaults to auto. */
  codexSandbox?: CodexSandboxPolicy;
  /** `CODEX_TRANSPORT`; defaults to the app server where it can stand in for exec. */
  codexTransport?: CodexTransport;
  /** Permission rules for tools that only read, which Claude Code runs unasked under Normal. */
  claudeReadRules?: readonly string[];
  /** The Antigravity pilot's executable; absent, there is no Antigravity provider. */
  antigravity?: { bin: string; sandbox?: boolean };
}): CliProviders {
  return {
    claude: new ClaudeProvider(options.claudeBin, options.claudeReadRules),
    codex: new CodexProvider(options.codexBin, options.isRepo, options.codexSandbox, options.codexTransport),
    ...(options.ompBin ? { omp: new OmpProvider(options.ompBin) } : {}),
    ...(options.antigravity
      ? { antigravity: new AntigravityProvider({ bin: options.antigravity.bin, ...(options.antigravity.sandbox !== undefined ? { sandbox: options.antigravity.sandbox } : {}) }) }
      : {}),
  };
}
