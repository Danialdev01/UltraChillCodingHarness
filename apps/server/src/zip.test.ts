import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { zipStream } from "./zip.js";

async function zip(entries: { name: string; data: string | null }[]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const source = entries.map(({ name, data }) => ({
    name,
    read: async () => (data === null ? null : Buffer.from(data)),
  }));
  for await (const chunk of zipStream(source)) chunks.push(chunk);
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
    const size = archive.readUInt32LE(at + 20);
    const nameLength = archive.readUInt16LE(at + 28);
    const local = archive.readUInt32LE(at + 42);
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    const start = local + 30 + archive.readUInt16LE(local + 26);
    const body = archive.subarray(start, start + size);
    out[name] = (method === 8 ? inflateRawSync(body) : body).toString("utf8");
    at += 46 + nameLength;
  }
  return out;
}

describe("zipStream", () => {
  it("writes each file under its name, deflated or stored, and leaves out what cannot be read", async () => {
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

  it("an empty folder is a valid, empty archive", async () => {
    expect(unzip(await zip([]))).toEqual({});
  });
});
