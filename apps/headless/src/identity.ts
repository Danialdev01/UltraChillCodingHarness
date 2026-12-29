import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { boxKeyFromPem, boxKeyMessage, boxKeyToPem, newBoxKeyPair, type BoxKeyPair } from "@ucch/node-link";
import { nodeAuthMessage } from "@ucch/protocol";

/**
 * The node's identity (plan10 B2): an Ed25519 keypair made on first boot,
 * and the node id main assigned when it joined. The private key never leaves
 * `identity/` (0600); main keeps only the public half and checks a fresh
 * signature on every connect.
 */

export interface NodeIdentity {
  privateKey: KeyObject;
  /** base64 raw 32-byte public key: what main stores. */
  publicKey: string;
  nodeId: string | null;
  /** X25519: what main seals logins for (plan10 E1). Kept beside the identity key. */
  box: BoxKeyPair;
}

const KEY_FILE = "node.key";
const ID_FILE = "node.json";
const BOX_FILE = "box.key";

export function rawPublicKey(key: KeyObject): string {
  const der = createPublicKey(key).export({ format: "der", type: "spki" });
  // An Ed25519 SPKI is a fixed 12-byte header and the 32-byte key.
  return Buffer.from(der.subarray(der.length - 32)).toString("base64");
}

/**
 * `injected`: the desktop keeps its device key in the OS keychain
 * (plan14 §1, Electron safeStorage) and hands it to the runtime it starts,
 * so the key is never written here in the clear; the node id it signed in
 * with comes the same way.
 */
export async function loadOrCreateIdentity(dir: string, injected?: { privateKeyPem: string; nodeId: string | null }): Promise<NodeIdentity> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  let privateKey: KeyObject;
  const pem = injected?.privateKeyPem ?? (await readFile(join(dir, KEY_FILE), "utf8").catch(() => null));
  if (pem) privateKey = createPrivateKey(pem);
  else {
    privateKey = generateKeyPairSync("ed25519").privateKey;
    await writeFile(join(dir, KEY_FILE), privateKey.export({ format: "pem", type: "pkcs8" }) as string, { mode: 0o600 });
  }
  // The desktop signing key comes from Electron safeStorage. Bind the
  // encrypted box key to that key and this grant, even on the same computer.
  const passphrase = injected ? createHash("sha256").update(injected.privateKeyPem).update(injected.nodeId ?? "").digest() : null;
  const path = join(dir, passphrase ? "desktop-box.pem" : BOX_FILE);
  const boxPem = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  let box: BoxKeyPair;
  if (boxPem) {
    const pem = passphrase ? createPrivateKey({ key: boxPem, passphrase }).export({ type: "pkcs8", format: "pem" }).toString() : boxPem;
    box = boxKeyFromPem(pem);
  } else {
    box = newBoxKeyPair();
    const pem = passphrase ? box.privateKey.export({ format: "pem", type: "pkcs8", cipher: "aes-256-cbc", passphrase }) : boxKeyToPem(box);
    await writeFile(path, pem, { mode: 0o600, flag: "wx" });
  }
  const saved = await readFile(join(dir, ID_FILE), "utf8")
    .then((t) => JSON.parse(t) as { nodeId?: string })
    .catch(() => ({}) as { nodeId?: string });
  return { privateKey, publicKey: rawPublicKey(privateKey), nodeId: injected ? injected.nodeId : (saved.nodeId ?? null), box };
}

export async function saveNodeId(dir: string, nodeId: string): Promise<void> {
  await writeFile(join(dir, ID_FILE), JSON.stringify({ nodeId }), { mode: 0o600 });
}

/**
 * Puts the keys main will not take again aside and makes new ones: a revoked
 * server that is added once more is a new server. Only a node without an id
 * may do this, since its id is worthless without its key.
 */
export async function renewIdentity(dir: string): Promise<NodeIdentity> {
  for (const file of [KEY_FILE, BOX_FILE]) await rm(join(dir, file), { force: true });
  return loadOrCreateIdentity(dir);
}

/** Forgets the node id (revoked): the key stays, but main will never accept it again. */
export async function forgetNodeId(dir: string): Promise<void> {
  await rm(join(dir, ID_FILE), { force: true });
}

export function signChallenge(identity: NodeIdentity, nonce: string, nodeId: string): string {
  return sign(null, nodeAuthMessage(nonce, nodeId), identity.privateKey).toString("base64");
}

/** Vouches for the box key: `hello` itself is not signed. */
export function signBoxKey(identity: NodeIdentity, nodeId: string): string {
  return sign(null, boxKeyMessage(nodeId, identity.box.publicKey), identity.privateKey).toString("base64");
}
