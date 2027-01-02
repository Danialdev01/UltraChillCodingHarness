import { rm, writeFile } from "@ucch/workspace-fs/fs";
import { join } from "node:path";
import type { CodexMcpServer } from "@ucch/providers";
import { shellQuote } from "./ssh-executor.js";

/**
 * The OMP bridge as a Claude Code or Codex turn is given it (solution §10.3):
 * an MCP server the CLI starts with `node`, configured by its environment
 * alone (`packages/omp-bridge/src/config.ts` reads it).
 *
 * The environment is the bridge's, not the CLI's. The OpenRouter key every
 * bridge call is billed to goes here and nowhere else, so the CLI's own
 * environment keeps no API key (`forbiddenEnvPresent`) and the CLI stays on
 * its subscription; the bridge hands the key to the `omp` it starts, with
 * every other credential dropped (`ompEnv`).
 */
export interface BridgeServer {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface BridgeServerInput {
  /** The `node` to run the bridge with: the server's own. */
  node: string;
  /** `OMP_BRIDGE_BIN`, the bundled `omp-bridge.mjs`. */
  bridgeBin: string;
  /** `OMP_BIN`. */
  ompBin: string;
  /**
   * OMP's own tools, and what they need: the subject's `omp/agent`
   * (`PI_CODING_AGENT_DIR`), this turn's bridge overlay (`writeOmpOverlay`)
   * and the OpenRouter key the calls bill. Null: the workspace has the OMP
   * bridge off, and the bridge offers `ucch_agent` alone.
   */
  omp: { agentDir: string; overlay: string; openrouterKey: string } | null;
  /** `ucch_agent` is offered: subagents on any harness (never to a subagent). */
  subagents: boolean;
  messaging?: boolean;
  /** The workspace's knowledge tools, answered by the server over the scheduler socket. */
  knowledge?: boolean;
  /** The code index's `code_*` tools (plan7 §5), answered by the server the same way. */
  codeIndex?: boolean;
  /** `image_generate`, answered by the server the same way (Claude Code only). */
  images?: boolean;
  /** `use_skill`, answered by the server the same way, from the turn owner's skills. */
  skills?: boolean;
  /** The project's environment variables (`env_*`), answered by the server the same way. */
  env?: boolean;
  /** `output_search` and `output_read` (plan12), answered by the server the same way. */
  outputs?: boolean;
  /** A run's `run_*` tools (plan15 L2), answered by the server the same way. */
  runs?: boolean;
  /** The Orchestrator's tools, or a staff session's report (plan20), answered by the server the same way. */
  role?: "orchestrator" | "staff" | null;
  /** A run evaluator's own tools (plan15 L5b): `run_feature_verdict`, `run_evidence_command`. */
  evaluator?: boolean;
  /** The worktree the CLI works in; every call runs there. */
  worktree: string;
  /** The server's scheduler socket and this turn's token for it (`BridgeLeases`). */
  schedulerSock: string;
  token: string;
  /** `OMP_BRIDGE_MAX_SECONDS`: `--max-time` for every call. */
  maxSeconds: number;
  /** Only a trusted project gets a language server or debugger (§0.3). */
  trusted: boolean;
  /** The overlay keeps the project's memory: `omp_recall` and `omp_retain` exist (§7.3). */
  memory: boolean;
  /** The workspace allows interactive widgets: `show_widget` exists. */
  widgets?: boolean;
  /**
   * The shared browser's tools (`browser_*`), run by the server over the
   * scheduler socket: all of them, or `browser_open` until it has succeeded.
   */
  browser?: boolean | "entry" | "full";
  /**
   * The Terminal section's agent on a CLI harness: the bridge lists the
   * `ssh_*` tools and nothing else (`UCCH_BRIDGE_SSH=1`), each answered by
   * the server on the conversation's SSH connection.
   */
  ssh?: boolean;
}

/** In UCCH Native the server's own `node` is the Electron binary, which is Node only when told so. */
const RUN_AS_NODE: Record<string, string> = process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {};

/** A shell command running one of the bridge's hook scripts with the server's own Node. */
export function hookCommand(file: string, env: Record<string, string> = RUN_AS_NODE): string {
  const prefix = Object.entries(env).map(([name, value]) => `${name}=${value} `).join("");
  return prefix + [process.execPath, file].map(shellQuote).join(" ");
}

export function bridgeServer(input: BridgeServerInput): BridgeServer {
  return {
    command: input.node,
    args: [input.bridgeBin],
    env: {
      ...RUN_AS_NODE,
      UCCH_OMP_BIN: input.ompBin,
      ...(input.omp
        ? {
            UCCH_OMP_AGENT_DIR: input.omp.agentDir,
            UCCH_OMP_OVERLAY: input.omp.overlay,
            OPENROUTER_API_KEY: input.omp.openrouterKey,
          }
        : { UCCH_BRIDGE_OMP_TOOLS: "0" }),
      ...(input.messaging ? { UCCH_BRIDGE_MESSAGING: "1" } : {}),
      ...(input.knowledge ? { UCCH_BRIDGE_KNOWLEDGE: "1" } : {}),
      ...(input.codeIndex ? { UCCH_BRIDGE_CODE_INDEX: "1" } : {}),
      ...(input.images ? { UCCH_BRIDGE_IMAGES: "1" } : {}),
      ...(input.skills ? { UCCH_BRIDGE_SKILLS: "1" } : {}),
      ...(input.env ? { UCCH_BRIDGE_ENV: "1" } : {}),
      ...(input.outputs ? { UCCH_BRIDGE_OUTPUTS: "1" } : {}),
      ...(input.runs ? { UCCH_BRIDGE_RUNS: "1" } : {}),
      ...(input.evaluator ? { UCCH_BRIDGE_EVALUATOR: "1" } : {}),
      ...(input.role ? { UCCH_BRIDGE_ROLE: input.role } : {}),
      ...(input.subagents ? { UCCH_BRIDGE_SUBAGENTS: "1" } : {}),
      UCCH_WORKTREE: input.worktree,
      UCCH_SCHEDULER_SOCK: input.schedulerSock,
      UCCH_BRIDGE_TOKEN: input.token,
      UCCH_BRIDGE_MAX_SECONDS: String(input.maxSeconds),
      ...(input.trusted ? { UCCH_OMP_TRUSTED: "1" } : {}),
      ...(input.memory ? { UCCH_OMP_MEMORY: "1" } : {}),
      ...(input.widgets ? { UCCH_WIDGETS: "1" } : {}),
      ...(input.browser ? { UCCH_BROWSER: input.browser === "entry" ? "entry" : "1" } : {}),
      ...(input.ssh ? { UCCH_BRIDGE_SSH: "1" } : {}),
    },
  };
}

/**
 * What one bridge call may take beyond `--max-time`, for the CLI's own
 * wait on the tool: the bridge's 35 s for a scheduler slot (`lease.ts`)
 * and its 30 s grace on the exchange (`call.ts`), plus a little.
 */
export const BRIDGE_CALL_OVERHEAD_SEC = 70;

/** The least a CLI waits when `video_read` is offered: the bridge gives it 330 s (`VIDEO_WAIT_MS`). */
export const VIDEO_READ_WAIT_SEC = 345;

/** How long a CLI waits on one `ucch_agent` call: the bridge's own hour (`SPAWN_WAIT_MS`). */
export const SUBAGENT_WAIT_SEC = 60 * 60;

/**
 * The bridge for one Codex turn. Codex takes its MCP servers as
 * `-c mcp_servers.omp.*` -- its own argv, which every user on the host can
 * read in `ps` -- so the environment goes in `<runDir>/<turnId>.bridge.json`
 * (0600), and the argv names only that file (`UCCH_BRIDGE_ENV_FILE`, read
 * by the bridge's `withEnvFile`). Codex waits up to `--max-time` plus the
 * bridge's overhead for a call; its own default is shorter than a call.
 */
export async function writeCodexBridge(
  runDir: string,
  turnId: string,
  server: BridgeServer,
  maxSeconds: number,
  /** A `ucch_agent` subagent runs a whole turn: Codex waits for it as long as Claude Code does. */
  subagents = false,
): Promise<{ mcp: CodexMcpServer; dispose(): Promise<void> }> {
  if (!/^[A-Za-z0-9-]+$/.test(turnId)) throw new Error(`not a turn id: ${turnId}`);
  const path = join(runDir, `${turnId}.bridge.json`);
  await writeFile(path, `${JSON.stringify(server.env, null, 2)}\n`, { mode: 0o600 });
  return {
    mcp: {
      command: server.command,
      args: server.args,
      env: { UCCH_BRIDGE_ENV_FILE: path },
      // A subagent runs a whole turn, and `db_query` (with the knowledge
      // tools), `use_skill`, `env_*` and every ssh tool may wait on a person's
      // approval: all get the long wait.
      toolTimeoutSec:
        subagents || server.env.UCCH_BRIDGE_KNOWLEDGE === "1" || server.env.UCCH_BRIDGE_SKILLS === "1" || server.env.UCCH_BRIDGE_ENV === "1" || server.env.UCCH_BRIDGE_SSH === "1"
          ? Math.max(SUBAGENT_WAIT_SEC, maxSeconds + BRIDGE_CALL_OVERHEAD_SEC)
          : Math.max(server.env.UCCH_BROWSER ? VIDEO_READ_WAIT_SEC : 0, maxSeconds + BRIDGE_CALL_OVERHEAD_SEC),
      // `codex exec` asks no one: unapproved, every tool not marked
      // read-only is refused. Codex already acts unasked in its sandbox
      // (UCCH's permission modes do not reach it), and so do these.
      toolsApproval: "approve",
    },
    dispose: () => rm(path, { force: true }),
  };
}

/**
 * What the capture hook and `ucch-capture` need to reach the output store
 * (plan12 Phase 3): the socket and this turn's token, in a 0600 file. The
 * CLI's environment names the file alone, so the token is in neither an
 * argv nor an environment a command might print.
 */
export async function writeCaptureEnv(
  runDir: string,
  turnId: string,
  server: BridgeServer,
): Promise<{ path: string; dispose(): Promise<void> }> {
  if (!/^[A-Za-z0-9-]+$/.test(turnId)) throw new Error(`not a turn id: ${turnId}`);
  const path = join(runDir, `${turnId}.capture.json`);
  const { UCCH_SCHEDULER_SOCK, UCCH_BRIDGE_TOKEN } = server.env;
  await writeFile(path, `${JSON.stringify({ UCCH_SCHEDULER_SOCK, UCCH_BRIDGE_TOKEN })}\n`, { mode: 0o600 });
  return { path, dispose: () => rm(path, { force: true }) };
}

/**
 * Writes Claude Code's `--mcp-config` for one turn to
 * `<runDir>/<turnId>.mcp.json`, mode 0600, and returns its path and a
 * disposer that deletes it. `runDir` is the subject's `claude/run`
 * (`ProviderService.cliRunDir`); the file holds the OpenRouter key.
 */
export async function writeClaudeMcpConfig(
  runDir: string,
  turnId: string,
  server: BridgeServer,
): Promise<{ path: string; dispose(): Promise<void> }> {
  if (!/^[A-Za-z0-9-]+$/.test(turnId)) throw new Error(`not a turn id: ${turnId}`);
  const path = join(runDir, `${turnId}.mcp.json`);
  await writeFile(path, `${JSON.stringify({ mcpServers: { omp: server } }, null, 2)}\n`, { mode: 0o600 });
  return { path, dispose: () => rm(path, { force: true }) };
}
