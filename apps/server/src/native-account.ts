import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NODE_METHODS } from "@ucch/protocol";
import { users, type Database } from "@ucch/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { DEV_USER_ID } from "./auth.js";

const schema = NODE_METHODS["device.account"].result.shape.defaults;
type Defaults = ReturnType<typeof schema.parse>;

/** The cloud account as the shell reads it from main: who the app shows, and their session preference. */
const Profile = z.object({
  name: z.string().max(200).nullable(),
  login: z.string().max(200).nullable(),
  email: z.string().max(320).nullable(),
  avatarUrl: z.string().regex(/^(https:\/\/|data:image\/)/).max(2_000_000).nullable(),
  sessionBranches: z.boolean(),
});
interface Port {
  postMessage(message: { type: "account-ready" }): void;
  on(event: "message", callback: (event: { data: { type?: string; defaults?: unknown; profile?: unknown } }) => void): void;
}

/** Only the utility process port may install defaults. No login material crosses it. */
export async function nativeAccount(db: Database, root: string, port = (process as unknown as { parentPort?: Port }).parentPort,
  /** The account main knows this computer's owner by, now and after each change; null when it is signed out. */
  onOwner: (owner: string | null) => void = () => {}) {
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
      sidebarMode: next?.appearance.sidebarMode ?? null,
      // Unlinking the computer does not change whose it is.
      ...(next ? { name: next.git.name, email: next.git.email } : {}),
    }).where(eq(users.id, DEV_USER_ID));
    current = next;
    onOwner(next?.owner ?? null);
  }
  async function show(value: unknown) {
    const { name, login, email, avatarUrl, sessionBranches } = Profile.parse(value);
    await db.update(users).set({ name: name ?? login, email, avatarUrl, sessionBranches }).where(eq(users.id, DEV_USER_ID));
  }
  const cached = await readFile(path, "utf8").catch(() => null);
  if (cached) current = schema.parse(JSON.parse(cached));
  onOwner(current?.owner ?? null);
  port?.on("message", ({ data }) => {
    if (data?.type === "cloud-profile") {
      writes = writes.then(() => show(data.profile)).catch(() => console.error("Could not show the cloud account"));
      return;
    }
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
