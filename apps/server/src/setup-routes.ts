import { randomInt, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { users, type Database } from "@ucch/db";
import { parseServerAddress, type SetupState } from "@ucch/protocol";
import type { Config } from "./config.js";
import { hashPassword } from "./password.js";
import type { AddressProbes, ServerAddressStore } from "./server-address.js";

/** No 0, O, 1, I or L: the code is read off a log and typed. */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const newCode = () => Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
const plain = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

type SetupConfig = Pick<Config, "ADDRESS_FROM_ENV" | "UCCH_NATIVE" | "DEV_AUTH_BYPASS" | "DEFAULT_USER_EMAIL" | "DEFAULT_USER_PASSWORD">;

/**
 * A new server's first setup: its address and its first account. Asked for
 * only while the environment names no address and nobody has an account, so a
 * server already in use never comes here. Whoever does it must read a code
 * from the server's log, which a stranger who finds the address first cannot.
 */
export class FirstSetup {
  #code: string | null = null;

  constructor(
    private readonly db: Database,
    private readonly config: SetupConfig,
    private readonly address: ServerAddressStore,
  ) {}

  async load(): Promise<void> {
    const { config } = this;
    if (config.ADDRESS_FROM_ENV || config.UCCH_NATIVE || config.DEV_AUTH_BYPASS || this.address.setupDone) return;
    const [anyone] = await this.db.select({ id: users.id }).from(users).limit(1);
    if (!anyone) this.#code = newCode();
  }

  get required(): boolean {
    return this.#code !== null;
  }

  /** The code as the log shows it, `ABCD-EFGH-JKMN`. */
  get code(): string | null {
    return this.#code?.replace(/(.{4})(?=.)/g, "$1-") ?? null;
  }

  get state(): SetupState {
    return { required: this.required, needsAccount: this.required && !this.#envAccount() };
  }

  accepts(code: string): boolean {
    const given = Buffer.from(plain(code));
    const expected = Buffer.from(this.#code ?? "");
    return expected.length > 0 && given.length === expected.length && timingSafeEqual(given, expected);
  }

  #envAccount(): { email: string; password: string } | null {
    const { DEFAULT_USER_EMAIL: email, DEFAULT_USER_PASSWORD: password } = this.config;
    return email && password ? { email, password } : null;
  }

  /** Saves the address and makes the admin, both or neither. Null when someone else got there first. */
  async finish(input: { origin: string; email?: string | undefined; password?: string | undefined; from?: string | undefined }): Promise<{ userId: string; origin: string } | { error: string } | null> {
    const parsed = parseServerAddress(input.origin);
    if (!parsed.ok) return { error: parsed.error };
    const account = this.#envAccount() ?? (input.email && input.password ? { email: input.email, password: input.password } : null);
    if (!account) return { error: "Enter an email and a password of at least 8 characters." };
    const email = account.email.trim().toLowerCase();
    const login = email.split("@")[0]!;
    const passwordHash = await hashPassword(account.password);
    const userId = await this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('ucch:first-setup', 0))`);
      const [anyone] = await tx.select({ id: users.id }).from(users).limit(1);
      if (anyone) return null;
      const [made] = await tx.insert(users).values({ email, passwordHash, login, name: login, isServerAdmin: true }).returning({ id: users.id });
      await this.address.write(tx, parsed.address, new Date().toISOString());
      return made!.id;
    });
    this.#code = null;
    if (!userId) return null;
    this.address.applied(parsed.address, { setup: true, from: input.from });
    return { userId, origin: parsed.address.origin };
  }

  /** Where a page request goes instead while setup is due, and the setup page once it is not. */
  redirectFor(method: string | undefined, path: string): string | null {
    if (method !== "GET" && method !== "HEAD") return null;
    if (this.required) return path === "/" || path === "/login" ? "/setup" : null;
    return path === "/setup" ? "/login" : null;
  }

  /** Until there is an address, the setup page may post to the host it was itself opened on. */
  originAllowed(path: string, origin: string | undefined, host: string | undefined): boolean {
    if (!this.required || !/^\/api\/setup(?:\/|\?|$)/.test(path) || !origin || !host) return false;
    return URL.parse(origin)?.host === host.toLowerCase();
  }
}

const Check = z.object({ code: z.string().max(100), origin: z.string().max(400) });
const Finish = Check.extend({
  email: z.string().trim().email("Enter a valid email address.").max(320).optional(),
  password: z.string().min(8, "The password needs at least 8 characters.").max(200).optional(),
});

export interface SetupRouteDeps {
  setup: FirstSetup;
  probes: AddressProbes;
  /** The admin's first workspace, and anything else a new account needs. */
  accountCreated(userId: string): Promise<void>;
}

export function registerSetupRoutes(app: FastifyInstance, { setup, probes, accountCreated }: SetupRouteDeps): void {
  const config = { rateLimit: { max: 10, timeWindow: "1 minute" } };
  const DONE = { error: "This server is already set up. Sign in instead.", code: "already_set_up" };
  const WRONG = { error: "That setup code is not right. Copy the newest one from the server's log.", code: "wrong_code" };

  app.get("/api/setup", async (_request, reply) => {
    void reply.header("cache-control", "no-store");
    return setup.state;
  });

  app.post("/api/setup/check", { config }, async (request, reply) => {
    if (!setup.required) return reply.code(409).send(DONE);
    const body = Check.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Enter the setup code and a domain." });
    if (!setup.accepts(body.data.code)) return reply.code(403).send(WRONG);
    const parsed = parseServerAddress(body.data.origin);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    return probes.check(parsed.address);
  });

  app.post("/api/setup", { config }, async (request, reply) => {
    if (!setup.required) return reply.code(409).send(DONE);
    const body = Finish.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "Fill in every field." });
    if (!setup.accepts(body.data.code)) return reply.code(403).send(WRONG);
    const result = await setup.finish({ ...body.data, from: request.headers.origin });
    if (!result) return reply.code(409).send(DONE);
    if ("error" in result) return reply.code(400).send(result);
    // The account exists by now: a workspace that fails can be made after signing in.
    await accountCreated(result.userId).catch((err: unknown) => request.log.error({ err }, "could not make the first workspace"));
    request.log.info({ origin: result.origin }, "first setup finished");
    return { origin: result.origin };
  });
}
