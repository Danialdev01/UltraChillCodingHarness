import type { CredentialRef } from "@ucch/protocol";
import type { NodeCredentials } from "./creds.js";

interface Port {
  postMessage(message: unknown): void;
  on(event: "message", callback: (event: { data: unknown }) => void): void;
  off(event: "message", callback: (event: { data: unknown }) => void): void;
}

/** Only the personal node's parent port can request a default login. */
export function desktopLogin(creds: Pick<NodeCredentials, "cachedVersion" | "acquire" | "release">,
  port = (process as unknown as { parentPort?: Port }).parentPort) {
  const active = new Map<string, Promise<CredentialRef | null>>();
  const release = async (runId: string) => {
    const pending = active.get(runId);
    active.delete(runId);
    const ref = await pending;
    if (ref) await creds.release(ref, runId);
  };
  const receive = ({ data }: { data: unknown }) => {
    const msg = data as Partial<Record<"type" | "runId" | "subject" | "provider", string>>;
    const { runId, subject, provider } = msg ?? {};
    if (!runId || !port) return;
    if (msg.type === "login-release") {
      void release(runId).catch(() => console.error("Could not release desktop login"));
      return;
    }
    if (msg.type !== "login-acquire" || !subject || active.has(runId) ||
        (provider !== "codex" && provider !== "claude")) return;
    const key = { subject, provider, dirName: provider };
    active.set(runId, (async () => {
      try {
        const version = await creds.cachedVersion(key);
        if (version !== null) {
          const ref = { ...key, version, envVar: provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR" };
          const dir = await creds.acquire(ref, runId);
          port.postMessage({ type: "login-result", runId, dir });
          return ref;
        }
        port.postMessage({ type: "login-result", runId, dir: null });
      } catch {
        port.postMessage({ type: "login-result", runId, failed: true });
      }
      active.delete(runId);
      return null;
    })());
  };
  port?.on("message", receive);
  return async () => {
    port?.off("message", receive);
    await Promise.all([...active.keys()].map(release));
  };
}
