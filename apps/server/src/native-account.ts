import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NODE_METHODS } from "@ucch/protocol";
import { users, type Database } from "@ucch/db";
import { eq } from "drizzle-orm";
import { DEV_USER_ID } from "./auth.js";

const schema = NODE_METHODS["device.account"].result.shape.defaults;
type Defaults = ReturnType<typeof schema.parse>;
interface Port {
  postMessage(message: { type: "account-ready" }): void;
  on(event: "message", callback: (event: { data: { type?: string; defaults?: unknown } }) => void): void;
}

/** Only the utility process port may install defaults. No login material crosses it. */
export async function nativeAccount(db: Database, root: string, port = (process as unknown as { parentPort?: Port }).parentPort) {
  const path = join(root, "device-account.json");
  let current: Defaults | null = null;
  let writes = Promise.resolve();
  async function apply(next: Defaults | null) {
    if (next) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      await writeFile(path + ".tmp", JSON.stringify(next), { mode: 0o600 });
      await rename(path + ".tmp", path);
    } else await rm(path, { force: true });
    await db.update(users).set({
      defaultProvider: next?.harness ?? null, defaultModel: next?.model ?? null,
      sidebarMode: next?.appearance.sidebarMode ?? null, name: next?.git.name ?? "Local User",
      email: next?.git.email ?? null,
    }).where(eq(users.id, DEV_USER_ID));
    current = next;
  }
  const cached = await readFile(path, "utf8").catch(() => null);
  if (cached) current = schema.parse(JSON.parse(cached));
  port?.on("message", ({ data }) => {
    if (data?.type !== "device-account" && data?.type !== "device-revoked") return;
    writes = writes.then(() => apply(data.type === "device-revoked" ? null : schema.parse(data.defaults)))
      .catch(() => console.error("Could not apply desktop account settings"));
  });
  port?.postMessage({ type: "account-ready" });
  return async () => {
    await writes;
    return { defaults: current };
  };
}
