import { eq } from "drizzle-orm";
import { users, type Database } from "@ucch/db";
import {
  FULL_ACCOUNT_ACCESS,
  accountAreaAllows,
  normalizeAccountAccess,
  type AccountAccess,
  type AccountArea,
} from "@ucch/protocol";

/** How long a read of `users.access` is reused before it is read again. */
const CACHE_MS = 10_000;

/**
 * What each account may reach (`users.access`), set by a server admin on
 * Settings -> Admin -> Users. A cap over the workspace role, never a grant;
 * a server admin is never capped.
 *
 * Read on every gated request (`areaOfRoute` below, the engine's chat check),
 * so a read is reused for a few seconds; a change made here drops it at once.
 */
export class AccountAccessService {
  readonly #cache = new Map<string, { access: AccountAccess; until: number }>();

  constructor(
    private readonly db: Database,
    private readonly isServerAdmin: (userId: string) => Promise<boolean>,
  ) {}

  async of(userId: string): Promise<AccountAccess> {
    const cached = this.#cache.get(userId);
    if (cached && cached.until > Date.now()) return cached.access;
    const access = (await this.isServerAdmin(userId)) ? FULL_ACCOUNT_ACCESS : await this.#stored(userId);
    this.#cache.set(userId, { access, until: Date.now() + CACHE_MS });
    return access;
  }

  async allows(userId: string, area: AccountArea, need: "view" | "full"): Promise<boolean> {
    return accountAreaAllows(await this.of(userId), area, need);
  }

  /** Why the account may not start sessions or send messages, or null when it may. */
  async chatRefusal(userId: string): Promise<string | null> {
    return (await this.of(userId)).chat
      ? null
      : "Your account may not start sessions or send messages. Ask the server's admin for chat access.";
  }

  /** Forgets what was read for an account, after its access or admin flag changed. */
  forget(userId?: string): void {
    if (userId) this.#cache.delete(userId);
    else this.#cache.clear();
  }

  async #stored(userId: string): Promise<AccountAccess> {
    const [row] = await this.db.select({ access: users.access }).from(users).where(eq(users.id, userId)).limit(1);
    return normalizeAccountAccess(row?.access);
  }
}

const AREA_NAMES: Record<AccountArea, string> = {
  terminal: "the Terminal section's servers",
  database: "database connections",
  knowledge: "the knowledge base",
  resources: "resource files",
};

/** What a refused request is told. */
export function areaRefusal(area: AccountArea, need: "view" | "full"): string {
  return need === "view"
    ? `Your account has no access to ${AREA_NAMES[area]}. Ask the server's admin for access.`
    : `Your account may only view ${AREA_NAMES[area]}. Ask the server's admin for full access.`;
}

/**
 * The area a route belongs to, and whether a request to it reads or changes:
 * matched on the route's pattern, so a route added later under the same
 * prefix is covered without remembering to ask. Null for anything else.
 *
 * Reads are GET and HEAD, with one exception: copying a resource file into a
 * project only reads the resource -- the project side is the project's own
 * check.
 */
export function areaOfRoute(method: string, url: string | undefined): { area: AccountArea; need: "view" | "full" } | null {
  if (!url) return null;
  const read = method === "GET" || method === "HEAD";
  const need = read ? "view" : "full";
  if (/^\/api\/(ssh-hosts|remote-chats)(\/|$)/.test(url) || /^\/api\/workspaces\/:id\/ssh-hosts(\/|$)/.test(url)) {
    return { area: "terminal", need };
  }
  if (/^\/api\/database-connections(\/|$)/.test(url) || /^\/api\/workspaces\/:id\/database-connections(\/|$)/.test(url)) {
    return { area: "database", need };
  }
  if (/^\/api\/workspaces\/:id\/(knowledge|notes)(\/|$)/.test(url)) return { area: "knowledge", need };
  if (/^\/api\/workspaces\/:id\/(resources|resource-stores)(\/|$)/.test(url)) return { area: "resources", need };
  if (url === "/api/projects/:hash/file/from-resource") return { area: "resources", need: "view" };
  return null;
}
