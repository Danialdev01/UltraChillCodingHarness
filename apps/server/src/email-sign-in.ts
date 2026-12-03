import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

/**
 * Signing in on a link that was sent to one address -- a file share for
 * named people, or an invite to join a workspace by email.
 *
 * The visitor types the address first. Where it has no account yet they set
 * a password, which makes one; where it has one they type its password.
 * Either way they leave with an ordinary session. Every caller checks that
 * the address is one the link was meant for *before* asking anything here,
 * so this never says whether some other address has an account.
 */
export interface EmailSignIn {
  /** What the address does next: make a password, type it, or use GitHub (an account with no password). */
  next(email: string): Promise<EmailSignInStep>;
  /**
   * Signs in -- or, for an address with no account, creates one with this
   * password -- and sets the session cookie. Null when it refused, having
   * already sent the reason.
   */
  signIn(request: FastifyRequest, reply: FastifyReply, email: string, password: string): Promise<string | null>;
}

export type EmailSignInStep = "set-password" | "password" | "github";

export const EmailBody = z.object({ email: z.string().trim().max(320).email() });
export const SignInBody = z.object({
  email: z.string().trim().max(320).email(),
  password: z.string().min(1).max(1024),
});

/** The shortest password a first visit may set, as Settings → Account asks. */
export const NEW_PASSWORD_MIN = 8;
