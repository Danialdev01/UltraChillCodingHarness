import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { eq, sql } from "drizzle-orm";
import { serverSettings, type Database } from "@ucch/db";
import { decryptSecret, encryptSecret } from "./crypto.js";
import type { Registry } from "./metrics.js";
import {
  currentGauges,
  diffSnapshots,
  digestWindow,
  HOUR_RETENTION_MS,
  NAMED_WINDOWS,
  turnsDigest,
  type MetricsHistory,
  type TurnsDigest,
  type WindowDigest,
  type WindowName,
} from "./metrics-history.js";

/**
 * The live-metrics URL, `/{secret}/metric`: the server's numbers -- request
 * and query latencies, real-user Web Vitals, the runtime -- as a JSON digest
 * an agent can read, or `?format=prom` for the Prometheus text. A server
 * admin generates it on Settings → Admin → Servers and hands it to whoever
 * should see the numbers; rotating it there retires the old one at once.
 *
 * The secret is 32 random bytes, so the URL is the credential. It is checked
 * by its SHA-256 in constant time; a wrong one gets the same 404 as any
 * missing page, so guessing learns nothing. It is kept encrypted with
 * `SECRET_KEY` so the admin page can show it again; without a key only its
 * hash is kept, and it is shown once, when made.
 *
 * Nothing it returns names a person, a workspace or a project: routes are
 * patterns, statements are SQL text without their parameters.
 */

/** `/{43 base64url characters}/metric`, with an optional trailing slash. */
const METRIC_PATH = /^\/([A-Za-z0-9_-]{43})\/metric\/?$/;

interface Stored {
  secretEncrypted?: string | null;
  secretHash?: string;
  createdAt?: string;
  rotatedAt?: string;
}

export interface MetricsUrlView {
  enabled: boolean;
  /** `/{secret}/metric`, or null when off or when it cannot be shown again. */
  path: string | null;
  /** False when no `SECRET_KEY` is set: the path is shown only when made. */
  revealable: boolean;
  createdAt: string | null;
  rotatedAt: string | null;
}

const sha256 = (value: string): Buffer => createHash("sha256").update(value).digest();

export class MetricsUrlStore {
  #stored: Stored = {};
  #hash: Buffer | null = null;

  constructor(
    private readonly db: Database,
    private readonly secretKey: string | undefined,
  ) {}

  async load(): Promise<void> {
    const [row] = await this.db
      .select({ metrics: serverSettings.metrics })
      .from(serverSettings)
      .where(eq(serverSettings.id, "server"))
      .limit(1);
    this.#set((row?.metrics ?? {}) as Stored);
  }

  #set(stored: Stored): void {
    this.#stored = stored;
    this.#hash = stored.secretHash ? Buffer.from(stored.secretHash, "hex") : null;
  }

  /** Whether a path is the live-metrics URL. Anything that is not answers false, cheaply. */
  matches(pathname: string): boolean {
    if (!this.#hash) return false;
    const match = METRIC_PATH.exec(pathname);
    if (!match) return false;
    return timingSafeEqual(sha256(match[1]!), this.#hash);
  }

  view(justMade?: string): MetricsUrlView {
    const enabled = this.#hash !== null;
    let secret = justMade ?? null;
    if (!secret && enabled && this.#stored.secretEncrypted && this.secretKey) {
      try {
        secret = decryptSecret(this.#stored.secretEncrypted, this.secretKey);
      } catch {
        secret = null;
      }
    }
    return {
      enabled,
      path: enabled && secret ? `/${secret}/metric` : null,
      revealable: Boolean(this.secretKey),
      createdAt: this.#stored.createdAt ?? null,
      rotatedAt: this.#stored.rotatedAt ?? null,
    };
  }

  /** Makes a new secret, retiring any old one. Returns the view with the new path. */
  async rotate(now = new Date()): Promise<MetricsUrlView> {
    const secret = randomBytes(32).toString("base64url");
    const next: Stored = {
      secretEncrypted: this.secretKey ? encryptSecret(secret, this.secretKey) : null,
      secretHash: sha256(secret).toString("hex"),
      createdAt: this.#stored.createdAt ?? now.toISOString(),
      rotatedAt: now.toISOString(),
    };
    await this.#save(next);
    return this.view(secret);
  }

  async disable(): Promise<MetricsUrlView> {
    await this.#save({});
    return this.view();
  }

  async #save(next: Stored): Promise<void> {
    await this.db
      .insert(serverSettings)
      .values({ id: "server", metrics: next })
      .onConflictDoUpdate({ target: serverSettings.id, set: { metrics: next, updatedAt: sql`now()` } });
    this.#set(next);
  }
}

export interface MetricsDigest {
  about: string;
  generatedAt: string;
  server: { bootId: string; startedAt: string; uptimeSeconds: number; build: string | null };
  /** Gauges as they stand now. */
  current: ReturnType<typeof currentGauges>;
  windows: Partial<Record<WindowName | "custom", WindowDigest>>;
}

const ABOUT =
  "UCCH live metrics. Times are milliseconds unless named *Seconds; percentiles are estimated from histogram buckets. " +
  "windows: 5m, 1h and 24h end now and survive restarts; boot is since this process started. " +
  "Query: ?window=5m|1h|24h|boot, ?since=ISO&until=ISO (up to 14 days back), ?format=prom for the raw Prometheus text.";

export interface MetricsUrlRouteDeps {
  store: MetricsUrlStore;
  history: MetricsHistory;
  registry: Registry;
  bootId: string;
  startedAt: number;
  build: string | null;
  principalFor(cookies: Record<string, string | undefined>): Promise<{ userId: string } | null>;
  isAdmin(userId: string): Promise<boolean>;
  audit(userId: string, action: string, summary: string): Promise<void>;
  now?: () => number;
}

export function registerMetricsUrlRoutes(app: FastifyInstance, deps: MetricsUrlRouteDeps): void {
  const now = deps.now ?? Date.now;

  app.get<{ Params: { secret: string }; Querystring: Record<string, string | undefined> }>(
    "/:secret/metric",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      if (!deps.store.matches(`/${request.params.secret}/metric`)) return reply.callNotFound();
      reply.header("cache-control", "no-store").header("x-robots-tag", "noindex").header("referrer-policy", "no-referrer");
      const query = request.query;
      if (query.format === "prom") {
        return reply.type("text/plain; version=0.0.4; charset=utf-8").send(await deps.registry.render());
      }

      const at = now();
      const live = await deps.registry.snapshot();
      const pending = deps.history.pending(live);
      const windows: MetricsDigest["windows"] = {};

      if (query.since || query.until) {
        const since = Date.parse(query.since ?? "");
        const until = query.until ? Date.parse(query.until) : at;
        if (!Number.isFinite(since) || !Number.isFinite(until) || since >= until) {
          return reply.code(400).send({ error: "since and until must be ISO dates, since before until" });
        }
        if (since < at - HOUR_RETENTION_MS) return reply.code(400).send({ error: "since may be at most 14 days back" });
        const range = await deps.history.range(since, Math.min(until, at), pending);
        windows.custom = digestWindow(range.data, { name: "custom", since: new Date(since), until: new Date(Math.min(until, at)), periods: range.periods });
      } else {
        const wanted = query.window;
        if (wanted && wanted !== "boot" && !(wanted in NAMED_WINDOWS)) {
          return reply.code(400).send({ error: "window must be 5m, 1h, 24h or boot" });
        }
        for (const [name, length] of Object.entries(NAMED_WINDOWS) as [keyof typeof NAMED_WINDOWS, number][]) {
          if (wanted && wanted !== name) continue;
          const range = await deps.history.range(at - length, at, pending);
          windows[name] = digestWindow(range.data, { name, since: new Date(at - length), until: new Date(at), periods: range.periods });
        }
        if (!wanted || wanted === "boot") {
          windows.boot = digestWindow(diffSnapshots(null, live), { name: "boot", since: new Date(deps.startedAt), until: new Date(at), periods: 0 });
        }
      }

      const body: MetricsDigest = {
        about: ABOUT,
        generatedAt: new Date(at).toISOString(),
        server: {
          bootId: deps.bootId,
          startedAt: new Date(deps.startedAt).toISOString(),
          uptimeSeconds: Math.round((at - deps.startedAt) / 1000),
          build: deps.build,
        },
        current: currentGauges(live),
        windows,
      };
      return body;
    },
  );

  const admin = async (
    request: { cookies: Record<string, string | undefined> },
    reply: { code(n: number): { send(body: unknown): unknown } },
  ): Promise<string | null> => {
    const principal = await deps.principalFor(request.cookies);
    if (!principal) {
      reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    if (!(await deps.isAdmin(principal.userId))) {
      reply.code(403).send({ error: "only a server admin can manage the live-metrics URL" });
      return null;
    }
    return principal.userId;
  };

  app.get("/api/admin/metrics-url", async (request, reply) => {
    const userId = await admin(request, reply);
    if (!userId) return reply;
    reply.header("cache-control", "no-store");
    return deps.store.view();
  });

  // Settings → Admin → Servers: where agent turns' time went (plan15 Phase 0).
  app.get("/api/admin/turn-timing", async (request, reply) => {
    const userId = await admin(request, reply);
    if (!userId) return reply;
    reply.header("cache-control", "no-store");
    const at = now();
    const pending = deps.history.pending(await deps.registry.snapshot());
    const windows: Partial<Record<"1h" | "24h", TurnsDigest>> = {};
    for (const name of ["1h", "24h"] as const) {
      windows[name] = turnsDigest((await deps.history.range(at - NAMED_WINDOWS[name], at, pending)).data);
    }
    return { generatedAt: new Date(at).toISOString(), windows };
  });

  app.post("/api/admin/metrics-url/rotate", async (request, reply) => {
    const userId = await admin(request, reply);
    if (!userId) return reply;
    const wasEnabled = deps.store.view().enabled;
    const view = await deps.store.rotate();
    await deps.audit(userId, "metrics_url.rotate", wasEnabled ? "Rotated the live-metrics URL" : "Created the live-metrics URL");
    reply.header("cache-control", "no-store");
    return view;
  });

  app.delete("/api/admin/metrics-url", async (request, reply) => {
    const userId = await admin(request, reply);
    if (!userId) return reply;
    const view = await deps.store.disable();
    await deps.audit(userId, "metrics_url.disable", "Turned off the live-metrics URL");
    return view;
  });
}

/** Whether a request path is the live-metrics URL's shape, before the secret is checked. */
export function looksLikeMetricsPath(pathname: string): boolean {
  return METRIC_PATH.test(pathname);
}
