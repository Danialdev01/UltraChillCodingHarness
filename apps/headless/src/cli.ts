import type { NodeStatusFile } from "@ucch/protocol";
import { loadNodeConfig, type NodeConfig } from "./config.js";
import { dockerCheck, printReport, realProbes, runDoctor } from "./doctor.js";
import { currentStatus, readStatus, statusPath } from "./status.js";

/**
 * The commands `ucch-node` runs inside the container (plan17 Phase 4):
 *
 *   status [--json]   what the running node last said; exit 0 when connected
 *   doctor [--json]   the checks in `doctor.ts`; exit 0 when none failed
 *   wait              follows a node that is joining: shows the code to
 *                     approve, exit 0 once it is connected
 *
 * `ucch-node` looks for the word UCCH_NODE_COMMAND in the bundle before it
 * calls any of them: an older build ignores its arguments and would start a
 * second node.
 */
const COMMANDS = ["status", "doctor", "wait"] as const;
export type NodeCommand = (typeof COMMANDS)[number];

/** What to run instead of the node, from the arguments or, where a process can only be given an environment, `UCCH_NODE_COMMAND`. */
export function commandOf(argv: string[], env: NodeJS.ProcessEnv): { command: NodeCommand; json: boolean } | null {
  const words = env.UCCH_NODE_COMMAND ? env.UCCH_NODE_COMMAND.split(" ") : argv;
  const command = COMMANDS.find((c) => c === words[0]);
  if (command) return { command, json: words.includes("--json") };
  if (words[0]) throw new Error(`unknown command ${JSON.stringify(words[0])}; use status, doctor or wait`);
  return null;
}

const SAID: Record<NodeStatusFile["state"], string> = {
  starting: "Starting",
  waiting_approval: "Waiting for approval",
  denied: "Turned down by an admin",
  connecting: "Not connected; trying again",
  connected: "Connected",
  refused: "Refused by main: this server is disabled",
  revoked: "Removed from main",
  stopped: "Stopped",
};

export function printStatus(s: NodeStatusFile): string {
  const rows: [string, string][] = [
    ["State", `${SAID[s.state]} (since ${s.since})`],
    ["Name", s.name],
    ["Main", s.mainUrl],
    ...(s.latencyMs === null ? [] : [["Latency", `${s.latencyMs} ms`] as [string, string]]),
    ["Runs", `${s.runs} of ${s.maxRuns}`],
    ["Version", s.version],
    ...(s.approval ? [["Code", s.approval.code] as [string, string], ["Approve at", s.approval.url] as [string, string]] : []),
    ...(s.lastError ? [["Last error", `${s.lastError.message} (${s.lastError.at})`] as [string, string]] : []),
  ];
  return rows.map(([k, v]) => `${k.padEnd(11)}${v}`).join("\n");
}

export interface WaitDeps {
  read: () => Promise<NodeStatusFile | null>;
  say: (text: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/** A node that shows neither a connection nor a code within this long is not going to. */
const WAIT_MS = 120_000;

export async function waitForNode(deps: WaitDeps): Promise<number> {
  let shown = "";
  const started = deps.now();
  let since = started;
  let problem = "";
  for (;;) {
    // What the node wrote before it was started or restarted says nothing about now.
    const file = await deps.read().then((f) => (f && Date.parse(f.updatedAt) >= started ? f : null));
    const s = file && currentStatus(file, deps.now());
    if (s?.state === "connected") {
      deps.say(`Connected to ${s.mainUrl} as “${s.name}”.`);
      return 0;
    }
    if (s?.state === "denied" || s?.state === "revoked" || s?.state === "refused") {
      deps.say(`${SAID[s.state]}.`);
      return 1;
    }
    if (s?.state === "waiting_approval" && s.approval) {
      // Waiting for a person: no limit but their patience.
      since = deps.now();
      if (s.approval.code !== shown) {
        shown = s.approval.code;
        deps.say(`\nA server admin approves this server:\n\n  Open  ${s.approval.url}\n  Code  ${s.approval.code}\n\nWaiting… (Ctrl+C stops waiting; the server keeps asking)`);
      }
    } else if (s?.lastError && s.lastError.message !== problem && Date.parse(s.lastError.at) >= since) {
      problem = s.lastError.message;
      deps.say(problem);
    }
    if (deps.now() - since > WAIT_MS) {
      deps.say(`The node did not connect within two minutes${s?.lastError ? `: ${s.lastError.message}` : ""}. Run \`ucch-node doctor\`.`);
      return 1;
    }
    await deps.sleep(1000);
  }
}

/** Runs one command and gives its exit code. */
export async function runCommand({ command, json }: { command: NodeCommand; json: boolean }, say: (text: string) => void, config: NodeConfig = loadNodeConfig()): Promise<number> {
  const read = () => readStatus(statusPath(config));
  if (command === "wait") return waitForNode({ read, say, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: Date.now });
  if (command === "doctor") {
    const report = await runDoctor(config, realProbes(config), dockerCheck(process.env));
    say(json ? JSON.stringify(report, null, 2) : printReport(report));
    return report.checks.some((c) => c.status === "fail") ? 1 : 0;
  }
  const file = await read();
  if (!file) {
    say(json ? "null" : "The node has never run here. Run `ucch-node up`.");
    return 1;
  }
  const status = currentStatus(file);
  say(json ? JSON.stringify(status, null, 2) : printStatus(status));
  return status.state === "connected" ? 0 : 1;
}
