/**
 * Writes and signs the release manifest (plan14 §6, CI step 3) from the
 * `app-*.tar.gz.json` asset records the pack jobs left in `--dir`:
 * `manifest.json` and `manifest.json.sig` (base64 Ed25519 over the exact
 * bytes), with the key from `DESKTOP_RELEASE_KEY` (PEM or base64 seed).
 *
 *   DESKTOP_RELEASE_KEY=... pnpm exec tsx scripts/desktop/sign-manifest.ts \
 *     --dir dist-desktop --sha <sha> --version 0.<run>.0 --shell-min 0.1.0 --protocol 1
 *
 * `--keygen` prints a new key pair instead (the private seed goes in the
 * DESKTOP_RELEASE_KEY secret, the public key in DESKTOP_RELEASE_PUBLIC_KEY).
 */
import { generateKeyPairSync } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseManifest, parsePrivateKey, parsePublicKey, rawPublicKeyBase64, signManifestBytes, verifyManifestBytes } from "../../apps/desktop/src/update/manifest.js";

const { values } = parseArgs({
  options: {
    dir: { type: "string", default: "dist-desktop" },
    sha: { type: "string" },
    version: { type: "string" },
    "shell-min": { type: "string", default: "0.1.0" },
    protocol: { type: "string", default: "1" },
    keygen: { type: "boolean", default: false },
  },
});

if (values.keygen) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64");
  console.log(`DESKTOP_RELEASE_KEY=${seed}`);
  console.log(`DESKTOP_RELEASE_PUBLIC_KEY=${rawPublicKeyBase64(publicKey)}`);
  process.exit(0);
}

const secret = process.env.DESKTOP_RELEASE_KEY;
if (!secret) throw new Error("DESKTOP_RELEASE_KEY is not set");
const privateKey = parsePrivateKey(secret);
const dir = values.dir!;
const records = (await readdir(dir)).filter((f) => /^app-.*\.tar\.gz\.json$/.test(f)).sort();
if (records.length === 0) throw new Error(`no app-*.tar.gz.json records in ${dir}`);
const assets = await Promise.all(records.map(async (f) => JSON.parse(await readFile(join(dir, f), "utf8"))));
const layer = JSON.parse(await readFile(join(dir, "app-layer.json"), "utf8")) as { sha: string };
const migrations = Number(process.env.UCCH_MIGRATIONS ?? (await readdir("packages/db/migrations")).filter((f) => /^\d{4}_.*\.sql$/.test(f)).length);

const manifest = parseManifest({
  sha: values.sha ?? layer.sha,
  version: values.version,
  shellMin: values["shell-min"],
  protocol: Number(values.protocol),
  migrations,
  assets,
});
const bytes = Buffer.from(JSON.stringify(manifest, null, 2));
const signature = signManifestBytes(bytes, privateKey);
// Check our own work against the public half before publishing.
const publicKey = process.env.DESKTOP_RELEASE_PUBLIC_KEY ? parsePublicKey(process.env.DESKTOP_RELEASE_PUBLIC_KEY) : null;
if (publicKey && !verifyManifestBytes(bytes, signature, publicKey)) throw new Error("DESKTOP_RELEASE_KEY does not match DESKTOP_RELEASE_PUBLIC_KEY");
await writeFile(join(dir, "manifest.json"), bytes);
await writeFile(join(dir, "manifest.json.sig"), signature);
console.log(`manifest ${manifest.version} (${manifest.sha.slice(0, 12)}): ${assets.length} assets, signed`);
