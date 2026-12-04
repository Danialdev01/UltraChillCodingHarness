import { z } from "zod";

/**
 * UCCH Connect (plan9): reaching this server from a phone or another computer
 * through a Cloudflare Tunnel the server runs itself, plus pairing a device
 * with a QR code and, optionally, approving new devices from a trusted one.
 */

/** `off`, a zero-config `trycloudflare.com` quick tunnel, or a named tunnel on your own hostname. */
export const ConnectMode = z.enum(["off", "quick", "named"]);
export type ConnectMode = z.infer<typeof ConnectMode>;

/** Which sign-ins the new-device approval gate applies to. */
export const ConnectApprovalScope = z.enum(["remote", "all"]);
export type ConnectApprovalScope = z.infer<typeof ConnectApprovalScope>;

/** A hostname without scheme, port or path: `ucch.example.com`. */
const Hostname = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .refine(
    (value) => value === "" || /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value),
    "Enter a hostname such as ucch.example.com, without https:// or a path.",
  );

/**
 * What `server_settings.connect` holds. The tunnel token is stored encrypted
 * (`tunnelTokenEnc`) and never leaves the server.
 */
export const ConnectSettings = z.object({
  mode: ConnectMode.default("off"),
  publicHostname: Hostname.default(""),
  tunnelTokenEnc: z.string().max(8192).default(""),
  requireDeviceApproval: z.boolean().default(false),
  approvalScope: ConnectApprovalScope.default("remote"),
  /** Set once QUIC kept failing: `cloudflared` then runs with `--protocol http2`. */
  forceHttp2: z.boolean().default(false),
});
export type ConnectSettings = z.infer<typeof ConnectSettings>;

/** The stored settings, field by field: one bad field falls back to its default, not the whole row. */
export function readConnectSettings(stored: unknown): ConnectSettings {
  const defaults = ConnectSettings.parse({});
  if (!stored || typeof stored !== "object") return defaults;
  const out: Record<string, unknown> = { ...defaults };
  for (const [key, field] of Object.entries(ConnectSettings.shape)) {
    const parsed = field.safeParse((stored as Record<string, unknown>)[key]);
    if (parsed.success) out[key] = parsed.data;
  }
  return out as ConnectSettings;
}

/** What an admin may change (`PUT /api/admin/connect`). The token is write-only: empty string removes it. */
export const ConnectSettingsPatch = z
  .object({
    mode: ConnectMode,
    publicHostname: Hostname,
    tunnelToken: z.string().trim().max(4096),
    requireDeviceApproval: z.boolean(),
    approvalScope: ConnectApprovalScope,
  })
  .partial()
  .strict();
export type ConnectSettingsPatch = z.infer<typeof ConnectSettingsPatch>;

export const TunnelState = z.enum(["off", "starting", "connected", "reconnecting", "stopping", "error", "binary_missing"]);
export type TunnelState = z.infer<typeof TunnelState>;

export interface TunnelStatus {
  state: TunnelState;
  mode: ConnectMode;
  /** The public address while a tunnel is up: `https://….trycloudflare.com` or `https://<hostname>`. */
  url: string | null;
  /** ISO time the state last changed. */
  since: string;
  lastError: string | null;
  protocol: "auto" | "http2";
}

/** Why the tunnel will not start on this server. */
export type ConnectRefusal = "disabled" | "dev_auth_bypass" | "test_environment" | "no_admin_login";

export interface ConnectView {
  status: TunnelStatus;
  settings: Omit<ConnectSettings, "tunnelTokenEnc">;
  hasToken: boolean;
  /** Fields set by environment variables, shown read-only. */
  envLocked: (keyof ConnectSettingsPatch)[];
  binary: { path: string; version: string | null } | null;
  refusal: ConnectRefusal | null;
  /** Named mode stores the token encrypted, which needs `SECRET_KEY`. */
  encryptionAvailable: boolean;
  /** Sessions that arrived through the tunnel or a pairing link. */
  remoteSessions: number;
}

/** How a session came to be: signed in directly, through the tunnel, or with a pairing link. */
export const SessionVia = z.enum(["local", "connect", "pairing"]);
export type SessionVia = z.infer<typeof SessionVia>;

/** What a pairing link signs the new device in with. */
export const PairingAccess = z.enum(["full", "read"]);
export type PairingAccess = z.infer<typeof PairingAccess>;

export const PairingCreate = z
  .object({
    access: PairingAccess.default("full"),
    label: z.string().trim().max(64).optional(),
  })
  .strict();
export type PairingCreate = z.infer<typeof PairingCreate>;

/** Crockford base32 without I, L, O and U: what a new device shows while it waits for approval. */
export const APPROVAL_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const APPROVAL_CODE_LENGTH = 6;

/** A typed code, normalized: case and look-alikes (O→0, I/L→1) forgiven, separators dropped. */
export function normalizeApprovalCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
}
