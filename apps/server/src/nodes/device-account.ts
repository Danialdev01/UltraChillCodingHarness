import { and, eq } from "drizzle-orm";
import { gitAccounts, users, workspaceMembers, type Database } from "@ucch/db";
import { NodeCallError, credentialAad, seal } from "@ucch/node-link";
import type { CredentialRef, NodeResult } from "@ucch/protocol";
import type { CredentialVault } from "./credential-vault.js";
import type { NodeStore } from "./store.js";

const providers = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" };

export async function accountDefaults(db: Database, id: string, fallback: string) {
  const [user] = await db.select({
    provider: users.defaultProvider, model: users.defaultModel, sidebar: users.sidebarMode,
    name: users.name, login: users.login, email: users.email, github: users.githubId,
  }).from(users).where(eq(users.id, id));
  if (!user) throw new Error("device owner missing");
  const [membership] = await db.select({ id: workspaceMembers.workspaceId }).from(workspaceMembers)
    .where(eq(workspaceMembers.userId, id)).orderBy(workspaceMembers.createdAt, workspaceMembers.workspaceId).limit(1);
  const [account] = await db.select({ login: gitAccounts.login }).from(gitAccounts)
    .where(and(eq(gitAccounts.userId, id), eq(gitAccounts.provider, "github"))).orderBy(gitAccounts.id).limit(1);
  return {
    owner: id, harness: user.provider ?? "native", model: user.model || fallback,
    appearance: { sidebarMode: user.sidebar === "orchestrator" ? "orchestrator" : "sessions" },
    git: { name: user.name || user.login, email: user.email },
    github: { linked: Boolean(account || user.github), login: account?.login ?? (user.github ? user.login : null) },
    workspaceId: membership?.id ?? null,
  };
}

type Key = Pick<CredentialRef, "subject" | "provider" | "dirName">;

export function deviceAccountHandlers(nodeId: string, nodes: Pick<NodeStore, "getNode">, vault: CredentialVault,
  defaults: (owner: string) => Promise<NodeResult<"device.account">["defaults"]>, boxKey: () => string | null) {
  const base = vault.handlers(nodeId);
  async function authorize(key?: Key) {
    const node = await nodes.getNode(nodeId);
    if (node && node.status !== "revoked" && node.status !== "disabled" && node.status !== "pending") {
      if (node.kind === "server" && key) return null;
      if (node.kind === "personal" && node.ownerUserId && (!key ||
        (key.subject === node.ownerUserId && Object.hasOwn(providers, key.provider) && key.dirName === key.provider))) return node.ownerUserId;
    }
    throw new NodeCallError("EUNSUPPORTED", "login unavailable to this device");
  }
  return {
    "creds.lease": async (key: Key) => {
      await authorize(key);
      return base["creds.lease"](key);
    },
    "creds.writeback": async (p: CredentialRef & { sealed: string }) => {
      const personal = Boolean(await authorize(p));
      if (personal) vault.requireLease(nodeId, p);
      return vault.writeback(nodeId, p, personal);
    },
    "device.account": async (input?: { defaultsOnly?: boolean }): Promise<NodeResult<"device.account">> => {
      const owner = await authorize();
      const box = boxKey();
      if (!owner || !box) throw new NodeCallError("EUNSUPPORTED", "signed device key required");
      if (input?.defaultsOnly) return { defaults: await defaults(owner), credentials: [] };
      const credentials = [];
      for (const [provider, envVar] of Object.entries(providers)) {
        const key = { subject: owner, provider, dirName: provider };
        const { files, row } = await vault.current(key);
        const login = files.filter(f => f.path === (provider === "claude" ? ".credentials.json" : "auth.json"));
        if (!login.length) continue;
        const ref = { ...key, version: row.version, envVar };
        credentials.push({ ...ref, sealed: seal(Buffer.from(JSON.stringify(login)), box, credentialAad(ref)) });
      }
      return { defaults: await defaults(owner), credentials };
    },
  };
}
