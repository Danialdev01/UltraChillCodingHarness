import { and, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { serverSettings, users, workspaceMembers, type Database } from "@ucch/db";
import {
  readConnectSettings,
  type ConnectRefusal,
  type ConnectSettings,
  type ConnectSettingsPatch,
  type ConnectView,
  type TunnelStatus,
} from "@ucch/protocol";
import { decryptSecret, encryptSecret } from "../crypto.js";
import type { TunnelConfig, TunnelRuntime } from "./tunnel-runtime.js";

/**
 * UCCH Connect's settings and the tunnel they drive (plan9 §B4, §A3).
 *
 * The settings are one jsonb column of `server_settings`, written through
 * and held in memory: the approval gate reads them on every sign-in. The
 * tunnel token is stored encrypted with `SECRET_KEY`, and never sent back.
 */

/** What the environment says, which wins over the stored settings. */
export interface ConnectEnv {
  CONNECT_MODE?: "off" | "quick" | "named" | undefined;
  CONNECT_TUNNEL_TOKEN?: string | undefined;
  CONNECT_PUBLIC_HOSTNAME?: string | undefined;
  DEV_AUTH_BYPASS: boolean;
  NODE_ENV: string;
  SECRET_KEY?: string | undefined;
}

export interface ConnectServiceDeps {
  db: Database;
  runtime: TunnelRuntime;
  env: ConnectEnv;
  /** Whether at least one server admin can sign in (a password or GitHub). */
  adminCanSignIn: () => Promise<boolean>;
  /** How many sessions arrived through the tunnel or a pairing link. */
  remoteSessionCount: () => Promise<number>;
  /** Turned off for this build: the tunnel never starts, at boot or on request. */
  disabled?: boolean;
}

export class ConnectRefusedError extends Error {
  constructor(readonly reason: ConnectRefusal | "not_configured") {
    super(REFUSAL_TEXT[reason]);
  }
}

export const REFUSAL_TEXT: Record<ConnectRefusal | "not_configured", string> = {
  disabled: "Remote access is turned off on this server for now.",
  dev_auth_bypass:
    "DEV_AUTH_BYPASS is on, so anyone reaching this server is signed in. Turn it off before exposing the server.",
  test_environment: "The tunnel does not run in a test environment.",
  no_admin_login: "No server admin can sign in with a password or GitHub yet. Set a password first.",
  not_configured: "Named mode needs a tunnel token and a public hostname.",
};

export class ConnectService {
  #stored: ConnectSettings = readConnectSettings({});

  constructor(private readonly deps: ConnectServiceDeps) {}

  async load(): Promise<ConnectSettings> {
    const [row] = await this.deps.db
      .select({ connect: serverSettings.connect })
      .from(serverSettings)
      .where(eq(serverSettings.id, "server"))
      .limit(1);
    this.#stored = readConnectSettings(row?.connect);
    return this.settings;
  }

  /** The settings in force: stored, with the environment's on top. */
  get settings(): ConnectSettings {
    const env = this.deps.env;
    return {
      ...this.#stored,
      ...(env.CONNECT_MODE ? { mode: env.CONNECT_MODE } : {}),
      ...(env.CONNECT_PUBLIC_HOSTNAME ? { publicHostname: env.CONNECT_PUBLIC_HOSTNAME.trim().toLowerCase() } : {}),
    };
  }

  get envLocked(): (keyof ConnectSettingsPatch)[] {
    const env = this.deps.env;
    const locked: (keyof ConnectSettingsPatch)[] = [];
    if (env.CONNECT_MODE) locked.push("mode");
    if (env.CONNECT_PUBLIC_HOSTNAME) locked.push("publicHostname");
    if (env.CONNECT_TUNNEL_TOKEN) locked.push("tunnelToken");
    return locked;
  }

  get status(): TunnelStatus {
    return this.deps.runtime.status;
  }

  /** The tunnel's hostname while it is up: requests sent there came through it. */
  get tunnelHost(): string | null {
    return this.deps.runtime.hostname;
  }

  get tunnelUrl(): string | null {
    return this.deps.runtime.publicUrl;
  }

  #hasToken(): boolean {
    return Boolean(this.deps.env.CONNECT_TUNNEL_TOKEN || this.#stored.tunnelTokenEnc);
  }

  #token(): string | null {
    if (this.deps.env.CONNECT_TUNNEL_TOKEN) return this.deps.env.CONNECT_TUNNEL_TOKEN;
    if (!this.#stored.tunnelTokenEnc || !this.deps.env.SECRET_KEY) return null;
    try {
      return decryptSecret(this.#stored.tunnelTokenEnc, this.deps.env.SECRET_KEY);
    } catch {
      return null;
    }
  }

  /** Why the tunnel may not run here, or null. Checked before every start. */
  async refusal(): Promise<ConnectRefusal | null> {
    if (this.deps.disabled) return "disabled";
    if (this.deps.env.DEV_AUTH_BYPASS) return "dev_auth_bypass";
    if (this.deps.env.NODE_ENV === "test") return "test_environment";
    if (!(await this.deps.adminCanSignIn())) return "no_admin_login";
    return null;
  }

  async update(patch: ConnectSettingsPatch): Promise<ConnectSettings> {
    const next: ConnectSettings = { ...this.#stored };
    const locked = new Set(this.envLocked);
    if (patch.mode !== undefined && !locked.has("mode")) next.mode = patch.mode;
    if (patch.publicHostname !== undefined && !locked.has("publicHostname")) next.publicHostname = patch.publicHostname;
    if (patch.requireDeviceApproval !== undefined) next.requireDeviceApproval = patch.requireDeviceApproval;
    if (patch.approvalScope !== undefined) next.approvalScope = patch.approvalScope;
    if (patch.tunnelToken !== undefined && !locked.has("tunnelToken")) {
      if (patch.tunnelToken === "") next.tunnelTokenEnc = "";
      else {
        if (!this.deps.env.SECRET_KEY) throw new Error("Storing a tunnel token needs SECRET_KEY to be set on the server.");
        next.tunnelTokenEnc = encryptSecret(patch.tunnelToken, this.deps.env.SECRET_KEY);
      }
    }
    await this.#save(next);
    return this.settings;
  }

  async #save(next: ConnectSettings): Promise<void> {
    await this.deps.db
      .insert(serverSettings)
      .values({ id: "server", connect: next })
      .onConflictDoUpdate({ target: serverSettings.id, set: { connect: next, updatedAt: sql`now()` } });
    this.#stored = next;
  }

  /** Remembers that QUIC failed here, so the next start goes straight to HTTP/2. */
  rememberHttp2(): void {
    if (this.#stored.forceHttp2) return;
    void this.#save({ ...this.#stored, forceHttp2: true }).catch(() => {});
  }

  /** The runtime's config for the settings in force, or a reason there is none. */
  #tunnelConfig(): TunnelConfig {
    const settings = this.settings;
    if (settings.mode === "quick") return { mode: "quick" };
    const token = this.#token();
    if (settings.mode !== "named" || !token || !settings.publicHostname) throw new ConnectRefusedError("not_configured");
    return { mode: "named", token, hostname: settings.publicHostname };
  }

  /** Starts the tunnel in the saved mode; throws `ConnectRefusedError` when it may not run. */
  async start(): Promise<TunnelStatus> {
    const refusal = await this.refusal();
    if (refusal) throw new ConnectRefusedError(refusal);
    if (this.settings.mode === "off") throw new ConnectRefusedError("not_configured");
    return this.deps.runtime.start(this.#tunnelConfig(), { forceHttp2: this.#stored.forceHttp2 });
  }

  stop(): Promise<void> {
    return this.deps.runtime.stop();
  }

  /** At boot: brings the saved tunnel back, unless it may not run. Returns why not, if it did not. */
  async resume(): Promise<string | null> {
    if (this.settings.mode === "off" || this.deps.disabled) return null;
    try {
      await this.start();
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async view(): Promise<ConnectView> {
    const { tunnelTokenEnc: _token, ...settings } = this.settings;
    const [refusal, remoteSessions, binary] = await Promise.all([
      this.refusal(),
      this.deps.remoteSessionCount(),
      this.deps.runtime.probeBinary(),
    ]);
    return {
      status: this.status,
      settings,
      hasToken: this.#hasToken(),
      envLocked: this.envLocked,
      binary,
      refusal,
      encryptionAvailable: Boolean(this.deps.env.SECRET_KEY),
      remoteSessions,
    };
  }
}

/**
 * Whether some server admin can sign in on their own: has a password, or a
 * real GitHub login (not the dev bypass user's placeholder). Admins are
 * `SERVER_ADMIN_EMAILS`, or with that empty any workspace owner or admin --
 * the same rule as `isServerAdmin`.
 */
export async function adminCanSignIn(db: Database, adminEmails: readonly string[]): Promise<boolean> {
  const canSignIn = or(
    sql`coalesce(${users.passwordHash}, '') <> ''`,
    and(isNotNull(users.githubId), ne(users.githubId, "dev")),
  );
  if (adminEmails.length > 0) {
    const [row] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(sql`lower(${users.email})`, [...adminEmails]), canSignIn))
      .limit(1);
    return Boolean(row);
  }
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .innerJoin(workspaceMembers, eq(workspaceMembers.userId, users.id))
    .where(and(inArray(workspaceMembers.role, ["owner", "admin"]), canSignIn))
    .limit(1);
  return Boolean(row);
}
