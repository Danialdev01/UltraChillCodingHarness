import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { eq, sql } from "drizzle-orm";
import { serverSettings, type Database } from "@ucch/db";
import { isIpHost, parseServerAddress, type AddressCheck, type AddressProbe, type ServerAddress, type ServerAddressView } from "@ucch/protocol";
import { webOrigin, type Config } from "./config.js";

type AddressKey = "ADDRESS_FROM_ENV" | "PUBLIC_WEB_ORIGIN" | "ROOT_DOMAIN" | "PUBLIC_SCHEME" | "PUBLIC_PREVIEW_PORT";
/** The server's own copy of its config, which is not frozen. */
type AddressConfig = { -readonly [K in keyof Pick<Config, AddressKey>]: Config[K] };

/**
 * Where people open this server. `ROOT_DOMAIN` or `PUBLIC_WEB_ORIGIN` in the
 * environment decides it when either is set, and nothing saved is looked at.
 * Otherwise it is the address saved at first setup or in Settings -> Admin.
 *
 * A saved address is written onto the server's one `config`, so everything
 * that builds a URL from it follows a change without a restart.
 */
export class ServerAddressStore {
  #saved: string | null = null;
  #setupDone = false;
  /** Addresses replaced since the server started: the tab that made a mistake can still undo it. */
  readonly #replaced = new Set<string>();
  readonly #envPreviewPort: number | undefined;

  constructor(
    private readonly db: Database,
    private readonly config: AddressConfig,
  ) {
    this.#envPreviewPort = config.PUBLIC_PREVIEW_PORT;
  }

  async load(): Promise<void> {
    const [row] = await this.db.select({ address: serverSettings.address }).from(serverSettings).where(eq(serverSettings.id, "server")).limit(1);
    const stored = (row?.address ?? {}) as { origin?: unknown; setupAt?: unknown };
    this.#setupDone = typeof stored.setupAt === "string";
    const parsed = typeof stored.origin === "string" ? parseServerAddress(stored.origin) : null;
    if (parsed?.ok) this.#apply(parsed.address);
  }

  /** Whether the first account was made on the setup page, so the default one is not wanted. */
  get setupDone(): boolean {
    return this.#setupDone;
  }

  get source(): ServerAddressView["source"] {
    if (this.config.ADDRESS_FROM_ENV) return "environment";
    return this.#saved ? "saved" : "default";
  }

  get origin(): string {
    return webOrigin(this.config);
  }

  /** The origins a browser may change things from. */
  allowedOrigins(): Set<string> {
    return new Set([this.origin, `${this.config.PUBLIC_SCHEME}://${this.config.ROOT_DOMAIN}`, ...this.#replaced]);
  }

  /** Saves the address. In a transaction, call `applied` once it has committed. */
  async write(db: Pick<Database, "insert">, address: ServerAddress, setupAt?: string): Promise<void> {
    const patch = { origin: address.origin, ...(setupAt ? { setupAt } : {}) };
    await db
      .insert(serverSettings)
      .values({ id: "server", address: patch })
      .onConflictDoUpdate({
        target: serverSettings.id,
        set: { address: sql`${serverSettings.address} || ${JSON.stringify(patch)}::jsonb`, updatedAt: sql`now()` },
      });
  }

  /** Puts a saved address into use. `from` is the origin it was changed from, still accepted until a restart. */
  applied(address: ServerAddress, options: { from?: string | undefined; setup?: boolean } = {}): void {
    if (options.setup) this.#setupDone = true;
    else this.#replaced.add(this.origin);
    if (options.from) this.#replaced.add(options.from);
    this.#apply(address);
  }

  #apply(address: ServerAddress): void {
    this.#saved = address.origin;
    if (this.config.ADDRESS_FROM_ENV) return;
    this.config.PUBLIC_WEB_ORIGIN = address.origin;
    this.config.ROOT_DOMAIN = address.hostname;
    this.config.PUBLIC_SCHEME = address.scheme;
    this.config.PUBLIC_PREVIEW_PORT = this.#envPreviewPort ?? address.port ?? undefined;
  }
}

const PROBE_HEADER = "x-ucch-probe";
const PROBE_TIMEOUT_MS = 6_000;

/**
 * Asks an address whether this very server answers there: a request with a
 * one-time value, which only this process knows the answer to. It is seen
 * before any routing by host, so it works for a domain not yet in use.
 */
export class AddressProbes {
  readonly #waiting = new Map<string, string>();

  /** Answers a probe. False for every other request. */
  handleRequest(req: IncomingMessage, res: ServerResponse): boolean {
    const nonce = req.headers[PROBE_HEADER];
    const answer = typeof nonce === "string" ? this.#waiting.get(nonce) : undefined;
    if (!answer) return false;
    res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
    res.end(answer);
    return true;
  }

  async check(address: ServerAddress, previewPort: number | null = address.port): Promise<AddressCheck> {
    const label = `p3000-${randomBytes(6).toString("hex")}`;
    const [app, preview] = await Promise.all([
      this.#probe(address.origin),
      isIpHost(address.hostname) ? null : this.#probe(`${address.scheme}://${label}.${address.hostname}${previewPort ? `:${previewPort}` : ""}`),
    ]);
    return { origin: address.origin, app, preview };
  }

  async #probe(origin: string): Promise<AddressProbe> {
    const nonce = randomBytes(24).toString("base64url");
    const answer = randomBytes(24).toString("base64url");
    this.#waiting.set(nonce, answer);
    try {
      const response = await fetch(`${origin}/api/setup/probe`, {
        headers: { [PROBE_HEADER]: nonce },
        redirect: "manual",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      // The first bytes are enough to tell; another server's page is not read whole.
      const reader = response.body?.getReader();
      const first = await reader?.read();
      await reader?.cancel().catch(() => {});
      return first?.value && Buffer.from(first.value).toString("utf8") === answer ? "ok" : "other";
    } catch (error) {
      return probeFailure(error);
    } finally {
      this.#waiting.delete(nonce);
    }
  }
}

/** Why a request failed, from what `fetch` threw. */
export function probeFailure(error: unknown): AddressProbe {
  if ((error as Error | null)?.name === "TimeoutError") return "timeout";
  const cause = (error as { cause?: { code?: unknown; errors?: { code?: unknown }[] } } | null)?.cause;
  const code = String(cause?.code ?? cause?.errors?.[0]?.code ?? "");
  if (/^(?:ENOTFOUND|EAI_AGAIN|ENODATA)$/.test(code)) return "dns";
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO|EPROTO/.test(code)) return "certificate";
  if (/^(?:ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ECONNRESET)$/.test(code)) return "refused";
  if (/TIMEDOUT|TIMEOUT/.test(code)) return "timeout";
  return "failed";
}
