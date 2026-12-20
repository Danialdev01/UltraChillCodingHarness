import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  assetUrl,
  compareVersions,
  fetchManifest,
  parsePrivateKey,
  parsePublicKey,
  rawPublicKeyBase64,
  selectUpdate,
  signManifestBytes,
  verifyAndParseManifest,
  verifyManifestBytes,
  type FetchLike,
  type Manifest,
} from "./manifest.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function manifest(over: Partial<Manifest> = {}): Manifest {
  return {
    sha: SHA_B,
    version: "0.12.0",
    shellMin: "0.10.0",
    protocol: 1,
    migrations: 89,
    assets: [
      { name: `app-${SHA_B}-linux-x64.tar.gz`, sha256: "c".repeat(64), size: 100, platform: "linux-x64" },
      { name: `app-${SHA_B}-win32-x64.tar.gz`, sha256: "d".repeat(64), size: 100, platform: "win32-x64" },
    ],
    ...over,
  };
}

const keys = () => generateKeyPairSync("ed25519");

describe("manifest signature", () => {
  it("verifies a good signature", () => {
    const { privateKey, publicKey } = keys();
    const bytes = Buffer.from(JSON.stringify(manifest()));
    const sig = signManifestBytes(bytes, privateKey);
    expect(verifyManifestBytes(bytes, sig, publicKey)).toBe(true);
    expect(verifyAndParseManifest(bytes, sig, publicKey).sha).toBe(SHA_B);
  });

  it("refuses changed bytes", () => {
    const { privateKey, publicKey } = keys();
    const bytes = Buffer.from(JSON.stringify(manifest()));
    const sig = signManifestBytes(bytes, privateKey);
    const tampered = Buffer.from(JSON.stringify(manifest({ sha: SHA_A })));
    expect(verifyManifestBytes(tampered, sig, publicKey)).toBe(false);
    expect(() => verifyAndParseManifest(tampered, sig, publicKey)).toThrow(/does not verify/);
  });

  it("refuses a signature from another key", () => {
    const signer = keys();
    const other = keys();
    const bytes = Buffer.from(JSON.stringify(manifest()));
    expect(verifyManifestBytes(bytes, signManifestBytes(bytes, signer.privateKey), other.publicKey)).toBe(false);
  });

  it("refuses garbage signatures without throwing", () => {
    const { publicKey } = keys();
    expect(verifyManifestBytes(Buffer.from("{}"), "not base64 at all", publicKey)).toBe(false);
    expect(verifyManifestBytes(Buffer.from("{}"), Buffer.alloc(64).toString("base64"), publicKey)).toBe(false);
  });

  it("round-trips raw base64 keys", () => {
    const { privateKey, publicKey } = keys();
    const raw = rawPublicKeyBase64(publicKey);
    expect(Buffer.from(raw, "base64")).toHaveLength(32);
    const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64");
    const bytes = Buffer.from("hello");
    expect(verifyManifestBytes(bytes, signManifestBytes(bytes, parsePrivateKey(seed)), parsePublicKey(raw))).toBe(true);
  });

  it("rejects a signed manifest with a bad field", () => {
    const { privateKey, publicKey } = keys();
    const bytes = Buffer.from(JSON.stringify({ ...manifest(), version: "latest" }));
    expect(() => verifyAndParseManifest(bytes, signManifestBytes(bytes, privateKey), publicKey)).toThrow(/version/);
  });
});

describe("fetchManifest", () => {
  it("reads both assets from desktop-latest by URL, never the API", async () => {
    const { privateKey, publicKey } = keys();
    const bytes = Buffer.from(JSON.stringify(manifest()));
    const sig = signManifestBytes(bytes, privateKey);
    const urls: string[] = [];
    const fetch: FetchLike = async (url) => {
      urls.push(url);
      const body = url.endsWith(".sig") ? Buffer.from(sig) : bytes;
      return { ok: true, status: 200, body: null, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) as ArrayBuffer };
    };
    const got = await fetchManifest({ repo: "o/r", publicKey, fetch });
    expect(got.version).toBe("0.12.0");
    expect(urls.sort()).toEqual([assetUrl("o/r", "desktop-latest", "manifest.json"), assetUrl("o/r", "desktop-latest", "manifest.json.sig")]);
    expect(urls.every((u) => u.startsWith("https://github.com/"))).toBe(true);
  });
});

describe("selectUpdate", () => {
  const base = { bad: [] as string[], shellVersion: "0.11.0", platform: "linux-x64" };

  it("installs a newer build for this platform", () => {
    const s = selectUpdate({ ...base, manifest: manifest(), current: { sha: SHA_A, version: "0.11.0" } });
    expect(s).toMatchObject({ action: "install", asset: { platform: "linux-x64" } });
  });

  it("installs on a first run with nothing installed", () => {
    expect(selectUpdate({ ...base, manifest: manifest(), current: null }).action).toBe("install");
  });

  it("does nothing for the current sha, a bad sha, or an older build", () => {
    expect(selectUpdate({ ...base, manifest: manifest(), current: { sha: SHA_B, version: "0.12.0" } })).toEqual({ action: "none", reason: "current" });
    expect(selectUpdate({ ...base, bad: [SHA_B], manifest: manifest(), current: { sha: SHA_A, version: "0.11.0" } })).toEqual({ action: "none", reason: "bad" });
    expect(selectUpdate({ ...base, manifest: manifest(), current: { sha: SHA_A, version: "0.13.0" } })).toEqual({ action: "none", reason: "older" });
  });

  it("asks for a new shell when this one is too old", () => {
    expect(selectUpdate({ ...base, shellVersion: "0.9.9", manifest: manifest(), current: { sha: SHA_A, version: "0.11.0" } })).toEqual({ action: "needs-shell", shellMin: "0.10.0" });
  });

  it("reports a platform with no asset", () => {
    expect(selectUpdate({ ...base, platform: "darwin-arm64", manifest: manifest(), current: null })).toEqual({ action: "none", reason: "no-asset" });
  });

  it("compares versions numerically", () => {
    expect(compareVersions("0.10.0", "0.9.0")).toBe(1);
    expect(compareVersions("0.9.0", "0.10.0")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  });
});
