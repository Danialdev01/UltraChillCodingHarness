import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";

/**
 * Sealed boxes for logins in flight between main and a node (plan10 E1).
 *
 * An ephemeral X25519 key agrees a secret with the recipient's key; HKDF
 * turns it into an AES-256-GCM key; the reference (who, which CLI, which
 * version) is the additional data, so a bundle cannot be replayed as
 * another login. This sits on top of the TLS link: a node's cache holds
 * only sealed bundles, and a token logged by a proxy is still ciphertext.
 */

const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");
const INFO = Buffer.from("ucch-creds-v1");

export interface BoxKeyPair {
  privateKey: KeyObject;
  /** base64 raw 32-byte public key. */
  publicKey: string;
}

export function rawX25519(key: KeyObject): string {
  const der = createPublicKey(key).export({ format: "der", type: "spki" });
  return Buffer.from(der.subarray(der.length - 32)).toString("base64");
}

export function x25519PublicKey(raw: string): KeyObject {
  const bytes = Buffer.from(raw, "base64");
  if (bytes.length !== 32) throw new Error("not an X25519 public key");
  return createPublicKey({ key: Buffer.concat([SPKI_X25519, bytes]), format: "der", type: "spki" });
}

export function newBoxKeyPair(): BoxKeyPair {
  const { privateKey } = generateKeyPairSync("x25519");
  return { privateKey, publicKey: rawX25519(privateKey) };
}

export function boxKeyFromPem(pem: string): BoxKeyPair {
  const privateKey = createPrivateKey(pem);
  return { privateKey, publicKey: rawX25519(privateKey) };
}

export function boxKeyToPem(pair: BoxKeyPair): string {
  return pair.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
}

function keyFor(shared: Buffer, epk: Buffer, rpk: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, Buffer.concat([epk, rpk]), INFO, 32));
}

/** Seals `plain` for the holder of `recipient` (a raw base64 X25519 key). */
export function seal(plain: Buffer, recipient: string, aad: string): string {
  const eph = generateKeyPairSync("x25519");
  const epk = Buffer.from(rawX25519(eph.privateKey), "base64");
  const rpk = Buffer.from(recipient, "base64");
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: x25519PublicKey(recipient) });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor(shared, epk, rpk), iv);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  // epk(32) | iv(12) | tag(16) | ciphertext
  return Buffer.concat([epk, iv, cipher.getAuthTag(), body]).toString("base64");
}

/** Opens a sealed box; throws when it was not sealed for this key or `aad` differs. */
export function open(sealed: string, pair: BoxKeyPair, aad: string): Buffer {
  const raw = Buffer.from(sealed, "base64");
  if (raw.length < 60) throw new Error("sealed box too short");
  const epk = raw.subarray(0, 32);
  const iv = raw.subarray(32, 44);
  const tag = raw.subarray(44, 60);
  const shared = diffieHellman({ privateKey: pair.privateKey, publicKey: x25519PublicKey(epk.toString("base64")) });
  const decipher = createDecipheriv("aes-256-gcm", keyFor(shared, epk, Buffer.from(pair.publicKey, "base64")), iv);
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(raw.subarray(60)), decipher.final()]);
}

/** What a bundle is bound to: one login folder at one version. */
export function credentialAad(ref: { subject: string; provider: string; dirName: string; version: number }): string {
  return `ucch-cred\0${ref.subject}\0${ref.provider}\0${ref.dirName}\0${ref.version}`;
}

/** The message a node signs to vouch for its box key: hello is not signed, auth is. */
export function boxKeyMessage(nodeId: string, boxKey: string): Buffer {
  return Buffer.from(`ucch-node-box-v1\0${nodeId}\0${boxKey}`);
}
