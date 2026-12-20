import { randomUUID } from "node:crypto";
import { DEV_USER_ID } from "./auth.js";

interface Port {
  postMessage(message: unknown): void;
  on(event: "message", callback: (event: { data: unknown }) => void): void;
}

export type BorrowLogin = (user: string, provider: "claude" | "codex") => Promise<{
  dir: string;
  release: () => void;
} | null>;

/** The server receives a temporary directory, never the contents of a login. */
export function nativeLogin(owner: () => Promise<string | undefined>,
  port = (process as unknown as { parentPort?: Port }).parentPort): BorrowLogin {
  const pending = new Map<string, (dir: string | null, failed: boolean) => void>();
  port?.on("message", ({ data }) => {
    const reply = data as { type?: string; runId?: string; dir?: string; failed?: boolean };
    if (reply?.type !== "login-result" || !reply.runId) return;
    pending.get(reply.runId)?.(reply.dir ?? null, !!reply.failed);
  });
  return async (user, provider) => {
    if (!port || user !== DEV_USER_ID) return null;
    const subject = await owner();
    if (!subject) return null;
    const runId = randomUUID();
    const release = () => port.postMessage({ type: "login-release", runId });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(runId);
        release();
        reject(new Error("Desktop login service timed out"));
      }, 15000);
      pending.set(runId, (dir, failed) => {
        clearTimeout(timer);
        pending.delete(runId);
        if (failed) reject(new Error("Could not open the cached desktop login"));
        else resolve(dir ? { dir, release } : null);
      });
      port.postMessage({ type: "login-acquire", subject, provider, runId });
    });
  };
}
