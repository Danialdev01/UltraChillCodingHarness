import type { ShellSettings } from "./settings.js";

/**
 * Who is signed in to the cloud account in this app, and so whether this
 * computer's projects may be shown. The first account to sign in owns them;
 * another account, or nobody, sees none. Only the server saying "signed out"
 * locks them: no connection, or a server that is down, leaves things as they
 * were, so local work carries on offline.
 */

export interface CloudResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

/** A request to the main server with the cloud view's own cookies. */
export type CloudFetch = (path: string, init?: { method?: string; body?: string | Buffer; headers?: Record<string, string>; timeoutMs?: number }) => Promise<CloudResponse>;

/** What the local server shows of the account: never a credential. */
export interface CloudProfile {
  userId: string;
  name: string | null;
  login: string | null;
  email: string | null;
  avatarUrl: string | null;
  sessionBranches: boolean;
}

export type CloudAccess = "owner" | "other-account" | "signed-out";

type Identity = Pick<ShellSettings, "owner" | "signedInAs">;

const text = (value: unknown) => (typeof value === "string" && value ? value : null);

export class CloudSession {
  online = false;
  profile: CloudProfile | null = null;
  #running: Promise<void> | null = null;
  /** Counts the servers used, so a late answer from the last one is dropped. */
  #server = 0;

  constructor(
    private readonly fetch: CloudFetch,
    private readonly identity: () => Identity,
    private readonly save: () => Promise<void>,
  ) {}

  get access(): CloudAccess {
    const { owner, signedInAs } = this.identity();
    if (!signedInAs) return "signed-out";
    return signedInAs === owner ? "owner" : "other-account";
  }

  /** Asks the server who is signed in. Callers at the same moment share one answer. */
  refresh(): Promise<void> {
    if (this.#running) return this.#running;
    const run: Promise<void> = this.#refresh(this.#server).finally(() => {
      if (this.#running === run) this.#running = null;
    });
    this.#running = run;
    return run;
  }

  /** The app now uses another server: what is known, or still being asked, is about the old one. */
  reset(): void {
    this.#server++;
    this.#running = null;
    this.online = false;
    this.profile = null;
  }

  async #refresh(server: number): Promise<void> {
    let me: CloudResponse;
    try {
      me = await this.fetch("/api/me");
    } catch {
      if (server === this.#server) this.online = false;
      return;
    }
    if (server !== this.#server) return;
    if (me.status === 401) {
      this.online = true;
      this.profile = null;
      await this.#set(null);
      return;
    }
    // Waiting for approval, a proxy's error page, a restart: nothing is known.
    this.online = me.ok || me.status === 403;
    if (!me.ok) return;
    const body = (await me.json().catch(() => null)) as Record<string, unknown> | null;
    const userId = text(body?.userId);
    if (!body || !userId) return;
    const settings = await this.fetch("/api/settings")
      .then(async (r) => (r.ok ? ((await r.json()) as { sessionBranches?: unknown }) : null))
      .catch(() => null);
    if (server !== this.#server) return;
    const avatar = text(body.avatarUrl);
    this.profile = {
      userId,
      name: text(body.name),
      login: text(body.login),
      email: text(body.email),
      avatarUrl: avatar && /^(https:\/\/|data:image\/)/.test(avatar) ? avatar : null,
      sessionBranches: settings ? settings.sessionBranches === true : (this.profile?.sessionBranches ?? false),
    };
    await this.#set(userId);
  }

  async #set(userId: string | null): Promise<void> {
    const identity = this.identity();
    const owner = identity.owner ?? userId;
    if (identity.signedInAs === userId && identity.owner === owner) return;
    identity.signedInAs = userId;
    identity.owner = owner;
    await this.save();
  }
}
