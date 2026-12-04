import { execFileSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openSecrets, safeEntryName, sealSecrets, WrongPassphraseError, ZipReader, ZipWriter } from "./ucchws.js";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "ucchws-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

async function build(path: string, entries: [string, Buffer | string | Readable][]): Promise<ZipWriter> {
  const out = createWriteStream(path);
  const zip = new ZipWriter(out);
  for (const [name, body] of entries) await zip.add(name, body);
  await zip.add("manifest.json", JSON.stringify({ files: zip.files }), { listed: false });
  await zip.finish();
  out.end();
  await finished(out);
  return zip;
}

describe("ucchws zip", () => {
  it("round-trips entries, streams and checksums, and opens with python's zipfile", async () => {
    const path = join(dir, "a.zip");
    const big = Buffer.alloc(3 * 1024 * 1024 + 17, 7);
    const zip = await build(path, [
      ["workspace.json", '{"name":"Acme"}'],
      ["resources/docs/big.bin", Readable.from([big.subarray(0, 1000), big.subarray(1000)])],
      ["empty.txt", ""],
    ]);
    expect(zip.files.map((f) => f.path)).toEqual(["workspace.json", "resources/docs/big.bin", "empty.txt"]);
    const r = await ZipReader.open(path);
    expect(r.names().sort()).toEqual(["empty.txt", "manifest.json", "resources/docs/big.bin", "workspace.json"]);
    expect((await r.buffer("resources/docs/big.bin")).equals(big)).toBe(true);
    expect((await r.buffer("empty.txt")).length).toBe(0);
    expect(await r.checksum("workspace.json")).toEqual({ size: 15, sha256: zip.files[0]!.sha256 });
    const listed = execFileSync("python3", ["-c", "import zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print(' '.join(sorted(z.namelist())))", path]).toString().trim();
    expect(listed).toBe("empty.txt manifest.json resources/docs/big.bin workspace.json");
  });

  it("refuses names that climb out", async () => {
    expect(safeEntryName("../x")).toBe(false);
    expect(safeEntryName("/etc/passwd")).toBe(false);
    expect(safeEntryName("a/./b")).toBe(false);
    expect(safeEntryName("a\\b")).toBe(false);
    expect(safeEntryName("knowledge/b/originals/d")).toBe(true);
    const zip = new ZipWriter(createWriteStream(join(dir, "bad.zip")));
    await expect(zip.add("../evil", "x")).rejects.toThrow(/bad entry name/);
  });

  it("finds a damaged file", async () => {
    const path = join(dir, "c.zip");
    await build(path, [["a.txt", "hello"]]);
    const r = await ZipReader.open(path);
    // The manifest above has no format fields: verify refuses it.
    await expect(r.verify()).rejects.toThrow(/manifest/);
    await writeFile(join(dir, "not.zip"), "plain text");
    await expect(ZipReader.open(join(dir, "not.zip"))).rejects.toThrow(/not a zip/);
  });
});

describe("secrets.enc (plan10 H2)", () => {
  it("opens with the passphrase and fails cleanly with another", async () => {
    const sealed = await sealSecrets({ secrets: [{ key: "DB_URL", value: "postgres://x" }] }, "correct horse", { N: 2 ** 12 });
    expect(sealed).toMatchObject({ v: 1, kdf: "scrypt", N: 4096, r: 8, p: 1 });
    expect(JSON.stringify(sealed)).not.toContain("postgres://x");
    expect(await openSecrets(sealed, "correct horse")).toEqual({ secrets: [{ key: "DB_URL", value: "postgres://x" }] });
    await expect(openSecrets(sealed, "wrong")).rejects.toBeInstanceOf(WrongPassphraseError);
  });

  it("uses scrypt N=2^17 by default", async () => {
    const sealed = await sealSecrets({ a: 1 }, "p");
    expect(sealed.N).toBe(2 ** 17);
    expect(await openSecrets(sealed, "p")).toEqual({ a: 1 });
  });
});
