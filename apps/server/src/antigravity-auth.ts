import { randomUUID } from "node:crypto";
import type { AntigravityLogin } from "@ucch/providers";

/**
 * The Antigravity pilot's sign-in (plan11).
 *
 * A sign-in is the CLI's own remote flow, `agy acp --login`: it prints a
 * Google link, the profile's owner opens it and pastes the code Google
 * shows back, and the code goes to that login process's stdin and nowhere
 * else. UCCH never sees a token: the CLI writes the login into the
 * profile's state directory itself.
 *
 * - One attempt per profile at a time; starting another ends the first.
 * - An attempt expires, ending its process.
 * - A code is taken only from the attempt's owner, for that attempt.
 * - The link and codes live in this process's memory for the attempt's
 *   life: never logged, stored or put in a transcript.
 */

/** How long a sign-in may wait for its code. */
export const ANTIGRAVITY_LOGIN_TTL_MS = 10 * 60_000;
/** How long the CLI gets to print its link. */
const URL_WAIT_MS = 30_000;
/** How long the CLI gets to finish once it has the code. */
const FINISH_WAIT_MS = 90_000;

export interface AntigravityLoginView {
  attemptId: string;
  /** Google's sign-in link, as the CLI printed it. Shown to the owner alone. */
  url: string;
  expiresAt: string;
}

export class AntigravityLoginError extends Error {
  constructor(
    readonly code: "forbidden" | "not_found" | "invalid" | "failed",
    message: string,
  ) {
    super(message);
    this.name = "AntigravityLoginError";
  }
}

export interface AntigravityAuthDeps {
  /** Whether `subject` is the pilot user (`ProviderService.antigravityEligible`). */
  eligible(subject: string): boolean;
  /** Starts `agy acp --login` in the profile's state directory. */
  start(subject: string, timeoutMs: number): Promise<AntigravityLogin>;
  /** The CLI finished signing in: forget cached health, usage and models. */
  signedIn(subject: string, profileId: string): Promise<void>;
  now?: () => number;
  ttlMs?: number;
}

interface Attempt {
  id: string;
  subject: string;
  profileId: string;
  /** The person who started it: the only one who may finish it. */
  ownerUserId: string;
  url: string;
  expiresAt: number;
  login: AntigravityLogin;
  timer: NodeJS.Timeout;
  finishing: boolean;
}

export class AntigravityAuth {
  /** By profile id: one attempt per profile. */
  readonly #attempts = new Map<string, Attempt>();

  constructor(private readonly deps: AntigravityAuthDeps) {}

  #now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * Starts a sign-in for the profile and returns the CLI's link. A sign-in
   * already open on the profile is ended first.
   */
  async begin(input: { subject: string; profileId: string; ownerUserId: string }): Promise<AntigravityLoginView> {
    if (!this.deps.eligible(input.subject) || input.subject !== input.ownerUserId) {
      throw new AntigravityLoginError("forbidden", "Antigravity is not available to this account.");
    }
    this.#end(input.profileId);
    const ttl = this.deps.ttlMs ?? ANTIGRAVITY_LOGIN_TTL_MS;
    const login = await this.deps.start(input.subject, ttl + FINISH_WAIT_MS);
    let url: string;
    try {
      url = await withTimeout(login.url, URL_WAIT_MS, "Antigravity did not print a Google sign-in link.");
    } catch (error) {
      login.cancel();
      throw new AntigravityLoginError("failed", error instanceof Error ? error.message : String(error));
    }
    const id = randomUUID();
    const expiresAt = this.#now() + ttl;
    const timer = setTimeout(() => this.#end(input.profileId, id), ttl);
    timer.unref?.();
    const attempt: Attempt = { id, subject: input.subject, profileId: input.profileId, ownerUserId: input.ownerUserId, url, expiresAt, login, timer, finishing: false };
    this.#attempts.set(input.profileId, attempt);
    // A process that ends by itself (cancelled elsewhere, crashed) closes its attempt.
    void login.done.then(() => {
      if (!attempt.finishing) this.#end(input.profileId, id);
    });
    return { attemptId: id, url, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** The open attempt on a profile, to its owner only. */
  current(profileId: string, userId: string): AntigravityLoginView | null {
    const attempt = this.#live(profileId);
    if (!attempt || attempt.ownerUserId !== userId) return null;
    return { attemptId: attempt.id, url: attempt.url, expiresAt: new Date(attempt.expiresAt).toISOString() };
  }

  /**
   * Hands the person's code to the attempt's login process and waits for it
   * to finish. Refused for anyone but the attempt's owner, for an attempt
   * that is not the profile's open one, and for anything that is not a code.
   */
  async submit(input: { profileId: string; attemptId: string; userId: string; code: string }): Promise<void> {
    const attempt = this.#live(input.profileId);
    if (!attempt || attempt.id !== input.attemptId) {
      throw new AntigravityLoginError("not_found", "That sign-in has ended. Start signing in again.");
    }
    if (attempt.ownerUserId !== input.userId) {
      throw new AntigravityLoginError("forbidden", "Only the person who started this sign-in can finish it.");
    }
    if (attempt.finishing) throw new AntigravityLoginError("invalid", "A code was already entered for this sign-in.");
    if (!attempt.login.submit(input.code)) {
      throw new AntigravityLoginError("invalid", "That is not a sign-in code. Paste the code Google showed after you signed in.");
    }
    attempt.finishing = true;
    let result: { ok: true } | { ok: false; error: string };
    try {
      result = await withTimeout(attempt.login.done, FINISH_WAIT_MS, "Antigravity did not finish signing in.");
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    this.#end(input.profileId, attempt.id);
    if (!result.ok) throw new AntigravityLoginError("failed", result.error);
    await this.deps.signedIn(attempt.subject, attempt.profileId);
  }

  /** Ends the attempt, when it is the caller's. */
  cancel(input: { profileId: string; attemptId: string; userId: string }): boolean {
    const attempt = this.#attempts.get(input.profileId);
    if (!attempt || attempt.id !== input.attemptId || attempt.ownerUserId !== input.userId) return false;
    this.#end(input.profileId, attempt.id);
    return true;
  }

  /** Ends every attempt of a subject: a sign-out, or the pilot turned off. */
  cancelAll(subject?: string): void {
    for (const attempt of [...this.#attempts.values()]) {
      if (subject === undefined || attempt.subject === subject) this.#end(attempt.profileId, attempt.id);
    }
  }

  #live(profileId: string): Attempt | null {
    const attempt = this.#attempts.get(profileId);
    if (!attempt) return null;
    if (attempt.expiresAt <= this.#now()) {
      this.#end(profileId, attempt.id);
      return null;
    }
    return attempt;
  }

  #end(profileId: string, attemptId?: string): void {
    const attempt = this.#attempts.get(profileId);
    if (!attempt || (attemptId !== undefined && attempt.id !== attemptId)) return;
    this.#attempts.delete(profileId);
    clearTimeout(attempt.timer);
    attempt.login.cancel();
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
