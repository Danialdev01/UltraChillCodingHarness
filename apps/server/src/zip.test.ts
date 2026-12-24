import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { crc32, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { zipStream } from "./zip.js";

async function zip(entries: { name: string; data: string | null }[], options?: { zip64From: number }): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const source = entries.map(({ name, data }) => ({
    name,
    open: async () =>
      data === null ? null : { size: Buffer.byteLength(data), stream: Readable.from(data === "" ? [] : [Buffer.from(data)]) },
  }));
  for await (const chunk of zipStream(source, options)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Every entry, read back through the central directory as an unzip tool would. */
function unzip(archive: Buffer): Record<string, string> {
  const end = archive.length - 22;
  expect(archive.readUInt32LE(end)).toBe(0x06054b50);
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  const out: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    expect(archive.readUInt32LE(at)).toBe(0x02014b50);
    const method = archive.readUInt16LE(at + 10);
    const extraLength = archive.readUInt16LE(at + 30);
    const nameLength = archive.readUInt16LE(at + 28);
    const local = archive.readUInt32LE(at + 42);
    const zip64 = archive.readUInt32LE(at + 20) === 0xffffffff;
    // Uncompressed first, then compressed, after the field's own 4 bytes.
    const extra = at + 46 + nameLength + 4;
    const size = zip64 ? Number(archive.readBigUInt64LE(extra + 8)) : archive.readUInt32LE(at + 20);
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const body = archive.subarray(start, start + size);
    expect(method).toBe(8);
    const data = inflateRawSync(body);
    expect(crc32(data)).toBe(archive.readUInt32LE(at + 16));
    expect(data.length).toBe(zip64 ? Number(archive.readBigUInt64LE(extra)) : archive.readUInt32LE(at + 24));
    out[name] = data.toString("utf8");
    at += 46 + nameLength + extraLength;
  }
  return out;
}

describe("zipStream", () => {
  it("writes each file under its name, and leaves out what cannot be read", async () => {
    const archive = await zip([
      { name: "docs/intro.md", data: "# Intro\n".repeat(200) },
      { name: "docs/a.bin", data: "x" },
      { name: "docs/gone.txt", data: null },
      { name: "docs/résumé.txt", data: "" },
    ]);
    expect(unzip(archive)).toEqual({
      "docs/intro.md": "# Intro\n".repeat(200),
      "docs/a.bin": "x",
      "docs/résumé.txt": "",
    });
  });

  it("gives a file too large for the plain fields zip64 ones", async () => {
    const files = [
      { name: "small.txt", data: "small" },
      { name: "large.txt", data: "large ".repeat(100) },
      { name: "after.txt", data: "after" },
    ];
    expect(unzip(await zip(files, { zip64From: 100 }))).toEqual(Object.fromEntries(files.map((f) => [f.name, f.data])));
  });

  it("reads a file no faster than the archive is taken", async () => {
    const chunk = randomBytes(64 * 1024);
    let read = 0;
    const stream = Readable.from(
      (function* () {
        for (let i = 0; i < 1_000; i++) {
          read++;
          yield chunk;
        }
      })(),
    );
    const archive = zipStream([{ name: "big.bin", open: async () => ({ size: chunk.length * 1_000, stream }) }]);
    await archive.next();
    await archive.next();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(read).toBeLessThan(100);
    // The browser gave up: the file is closed with it.
    await archive.return(undefined);
    await expect.poll(() => stream.destroyed).toBe(true);
  });

  it("fails, rather than passing half a file off as whole, when a read breaks", async () => {
    const stream = Readable.from(
      (async function* () {
        yield Buffer.from("half");
        throw new Error("the disk went away");
      })(),
    );
    const read = async () => {
      for await (const _ of zipStream([{ name: "a.txt", open: async () => ({ size: 8, stream }) }]));
    };
    await expect(read()).rejects.toThrow("the disk went away");
  });

  it("an empty folder is a valid, empty archive", async () => {
    expect(unzip(await zip([]))).toEqual({});
  });
});
