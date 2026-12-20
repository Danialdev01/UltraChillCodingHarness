import { randomBytes, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The device key (plan14 §1, §8): an Ed25519 pair made on first run. The
 * private half is kept encrypted by the OS keychain through Electron
 * `safeStorage` (DPAPI on Windows; libsecret or kwallet on Linux). Where no
 * keychain is available it falls back to a plain file with mode 0600, and
 * says so, so the sign-in screen can warn.
 *
 * Written against a `Crypt` slice of safeStorage, so it is tested without
 * Electron.
 */

export interface Crypt {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface DeviceKey {
  privateKey: KeyObject;
  /** PKCS#8 PEM, handed to the runtime it starts. */
  privateKeyPem: string;
  /** base64 of the raw 32-byte public key: what main registers. */
  publicKey: string;
  /** False: kept in a 0600 file because no keychain was available. */
  protected: boolean;
}

const ENCRYPTED = "device.key.enc";
const PLAIN = "device.key";

export function rawPublicKey(key: KeyObject): string {
  const der = createPublicKey(key).export({ format: "der", type: "spki" });
  return Buffer.from(der.subarray(der.length - 32)).toString("base64");
}

function toKey(pem: string, protectedKey: boolean): DeviceKey {
  const privateKey = createPrivateKey(pem);
  return { privateKey, privateKeyPem: pem, publicKey: rawPublicKey(privateKey), protected: protectedKey };
}

async function writeAtomic(file: string, data: string | Buffer): Promise<void> {
  const tmp = `${file}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, file);
}

export async function loadOrCreateDeviceKey(dir: string, crypt: Crypt): Promise<DeviceKey> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  const secure = crypt.isEncryptionAvailable();

  const encrypted = await readFile(join(dir, ENCRYPTED)).catch(() => null);
  if (encrypted) {
    if (!secure) throw new Error("the device key is in the keychain, but the keychain is not available; unlock it and restart UCCH");
    return toKey(crypt.decryptString(encrypted), true);
  }

  const plain = await readFile(join(dir, PLAIN), "utf8").catch(() => null);
  if (plain) {
    // A keychain that has appeared since: move the key into it.
    if (secure) {
      await writeAtomic(join(dir, ENCRYPTED), crypt.encryptString(plain));
      await rm(join(dir, PLAIN), { force: true });
      return toKey(plain, true);
    }
    return toKey(plain, false);
  }

  const pem = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }) as string;
  if (secure) await writeAtomic(join(dir, ENCRYPTED), crypt.encryptString(pem));
  else await writeAtomic(join(dir, PLAIN), pem);
  return toKey(pem, secure);
}

/** Sign out device, or a revoked key: the next sign-in makes a new key (main refuses a key it has seen). */
export async function forgetDeviceKey(dir: string): Promise<void> {
  await rm(join(dir, ENCRYPTED), { force: true });
  await rm(join(dir, PLAIN), { force: true });
}

/** The database encryption key must survive device unlink and re-pairing. */
export async function loadRuntimeSecret(dir: string, crypt: Crypt): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const encrypted = join(dir, "runtime.key.enc");
  const plain = join(dir, "runtime.key");
  const read = (path: string) => readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const stored = await read(encrypted);
  const secure = crypt.isEncryptionAvailable();
  if (stored && !secure) throw new Error("Unlock the keychain to read the runtime encryption key");
  const fallback = stored ? null : await read(plain);
  const key = stored ? crypt.decryptString(stored) : fallback?.toString("utf8") ?? randomBytes(32).toString("hex");
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("Invalid runtime encryption key");
  if (!stored && secure) {
    await writeAtomic(encrypted, crypt.encryptString(key));
    await rm(plain, { force: true });
  } else if (!stored && !fallback) {
    await writeAtomic(plain, key);
  }
  return key;
}
