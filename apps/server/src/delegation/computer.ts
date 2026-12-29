import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** What only a desktop's server does for delegated work: say what the computer has, and talk to the shell around it. */

const SYSTEMS: Partial<Record<NodeJS.Platform, string>> = { win32: "Windows", linux: "Linux", darwin: "macOS" };
let known: Promise<string[]> | null = null;

/** The computer's system and graphics card: what a task may need that the servers lack. */
export function computerAbilities(): Promise<string[]> {
  return (known ??= (async () => {
    const found = [SYSTEMS[process.platform] ?? process.platform];
    const cards = await promisify(execFile)("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"], { timeout: 5_000, windowsHide: true }).then(
      ({ stdout }) => stdout.split("\n").map((line) => line.trim()).filter(Boolean),
      () => [],
    );
    return [...found, ...[...new Set(cards)].slice(0, 4).map((name) => `GPU ${name}`.slice(0, 100))];
  })());
}

interface Port {
  postMessage(message: unknown): void;
  on(event: "message", listener: (event: { data: { type?: string } }) => void): void;
}
const port = () => (process.env.UCCH_NATIVE === "1" ? (process as unknown as { parentPort?: Port }).parentPort : undefined);

export function notifyShell(message: { type: "delegate-consent"; title: string; body: string } | { type: "delegate-activity"; waiting: number; running: number }): void {
  port()?.postMessage(message);
}

export function onShell(type: "delegate-stop-all", listener: () => void): void {
  port()?.on("message", ({ data }) => {
    if (data?.type === type) listener();
  });
}
