import { arch } from "node:os";
import type { DeviceSignInPoll, DeviceSignInStarted } from "@ucch/protocol";
import type { NodeIdentity } from "./identity.js";
import { JoinError, NODE_VERSION, nodeOs } from "./link.js";

/**
 * A server that joins without a token (plan17 D9): it asks main for a code,
 * shows it, and waits until a server admin approves it in the browser. The
 * same flow as a desktop's sign-in, asked for as a server. An expired code is
 * replaced by a new one, and a main that cannot be reached is tried again:
 * this waits as long as it takes.
 */

export interface Approval {
  code: string;
  url: string;
  expiresAt: string;
}

export interface ApprovalOptions {
  mainUrl: string;
  name: string;
  /** The machine's system, for the approval page. */
  label?: string;
  identity: () => NodeIdentity;
  /** New keys, when main knows these from a server it removed. */
  renewIdentity: () => Promise<NodeIdentity>;
  onCode: (approval: Approval) => void;
  onDenied: () => void;
  onProblem: (message: string) => void;
  signal: AbortSignal;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** An admin said no. The node stays up and does not ask again by itself. */
export class DeniedError extends JoinError {}

const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 30_000;

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** The new node's id, or null when `signal` ended the wait. */
export async function requestApproval(options: ApprovalOptions): Promise<string | null> {
  const { signal } = options;
  const sleep = options.sleep ?? wait;
  let failures = 0;
  let renewed = false;

  /** The answer, or null when main could not be reached or is busy: try again after a pause. */
  const post = async (path: string, body: unknown): Promise<Response | null> => {
    try {
      const res = await (options.fetch ?? fetch)(`${options.mainUrl}/api/nodes/device/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      });
      if (res.status !== 429 && res.status < 500) {
        failures = 0;
        return res;
      }
      options.onProblem(`main answered ${res.status}`);
    } catch (error) {
      if (signal.aborted) return null;
      const e = error as Error & { cause?: Error };
      options.onProblem(`main could not be reached: ${e.cause?.message ?? e.message}`);
    }
    await sleep(Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.min(failures++, 4)), signal);
    return null;
  };

  while (!signal.aborted) {
    const res = await post("start", {
      publicKey: options.identity().publicKey,
      name: options.name.slice(0, 64),
      os: nodeOs(),
      arch: arch(),
      appVersion: NODE_VERSION,
      kind: "server",
      ...(options.label ? { label: options.label } : {}),
    });
    if (!res) continue;
    if (res.status === 409 && !renewed) {
      renewed = true;
      await options.renewIdentity();
      continue;
    }
    const started = (await res.json().catch(() => ({}))) as Partial<DeviceSignInStarted> & { error?: string };
    if (!res.ok || !started.deviceCode || !started.userCode || !started.verificationUrl || !started.expiresAt) throw new JoinError(`main refused the request to join: ${started.error ?? res.status}`);
    if (started.kind !== "server") throw new JoinError("This main is too old to approve a server in the browser. Update it, or set UCCH_JOIN_TOKEN to a token from Admin → Servers.");
    options.onCode({ code: started.userCode, url: started.verificationUrl, expiresAt: started.expiresAt });

    while (!signal.aborted) {
      await sleep(Math.max(1, started.interval ?? 5) * 1000, signal);
      if (signal.aborted) return null;
      const polled = await post("poll", { deviceCode: started.deviceCode });
      if (!polled) continue;
      // Expired: ask for another code.
      if (polled.status === 410) break;
      const answer = (await polled.json().catch(() => null)) as DeviceSignInPoll | { error?: string } | null;
      if (!polled.ok || !answer || !("status" in answer)) throw new JoinError(`main refused the request to join: ${(answer as { error?: string } | null)?.error ?? polled.status}`);
      if (answer.status === "approved") return answer.nodeId;
      if (answer.status === "denied") {
        options.onDenied();
        throw new DeniedError("A server admin turned this server down. Run `ucch-node restart` to ask again.");
      }
    }
  }
  return null;
}
