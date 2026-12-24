import { pipeline, type Readable } from "node:stream";
import { createDeflateRaw, crc32 } from "node:zlib";

/**
 * A .zip written as it goes, for downloading a folder.
 *
 * Small on purpose: one file at a time is streamed through deflate, with its
 * checksum and sizes in a data descriptor after it, so neither the folder nor
 * any file in it is ever held in memory whole. Zip64 fields are written only
 * for a file, an archive or a count too large for the plain ones, so an
 * ordinary folder opens in any unzip tool.
 */

export interface ZipFile {
  /** The size on disk: whether the entry needs zip64 is decided before its bytes are read. */
  size: number;
  stream: Readable;
}

export interface ZipEntry {
  /** The path inside the archive, `/`-separated. */
  name: string;
  /** Opens the file, or null to leave it out (gone, refused). */
  open: () => Promise<ZipFile | null>;
}

const MAX_32 = 0xffff_ffff;
const MAX_16 = 0xffff;

/**
 * File sizes from here on get zip64 fields. Short of the real limit: a file
 * that does not compress comes out of deflate slightly larger than it went in.
 */
const ZIP64_FROM = 0xf000_0000;

/** `zip64From` is for tests, which cannot write 4 GiB to reach the format. */
export async function* zipStream(
  entries: Iterable<ZipEntry> | AsyncIterable<ZipEntry>,
  { zip64From = ZIP64_FROM }: { zip64From?: number } = {},
): AsyncGenerator<Buffer> {
  const central: Buffer[] = [];
  let offset = 0;
  let count = 0;
  const { time, date } = dosDateTime(new Date());

  for await (const entry of entries) {
    const file = await entry.open().catch(() => null);
    if (!file) continue;

    const name = Buffer.from(entry.name, "utf8");
    const large = file.size >= zip64From;
    const start = offset;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(large ? 45 : 20, 4); // version needed
    local.writeUInt16LE(0x0808, 6); // data descriptor follows; names are UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    // checksum and sizes are in the descriptor
    local.writeUInt16LE(name.length, 26);
    // Zip64 sizes, zero here too: their presence makes the descriptor's 64-bit.
    const localExtra = large ? zip64Extra([0, 0]) : Buffer.alloc(0);
    if (large) {
      local.writeUInt32LE(MAX_32, 18);
      local.writeUInt32LE(MAX_32, 22);
    }
    local.writeUInt16LE(localExtra.length, 28);
    const head = Buffer.concat([local, name, localExtra]);
    yield head;
    offset += head.length;

    let crc = 0;
    let size = 0;
    let compressed = 0;
    const body = pipeline(
      file.stream,
      async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          crc = crc32(chunk, crc);
          size += chunk.length;
          yield chunk;
        }
      },
      createDeflateRaw(),
      // A read that fails part way reaches the loop below as `body`'s error,
      // and fails the download: half a file must not pass for a whole one.
      () => {},
    );
    for await (const chunk of body as AsyncIterable<Buffer>) {
      compressed += chunk.length;
      yield chunk;
    }
    if (!large && (size > MAX_32 || compressed > MAX_32)) throw new Error(`${entry.name} grew while it was being read`);

    const descriptor = Buffer.alloc(large ? 24 : 16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc, 4);
    if (large) {
      descriptor.writeBigUInt64LE(BigInt(compressed), 8);
      descriptor.writeBigUInt64LE(BigInt(size), 16);
    } else {
      descriptor.writeUInt32LE(compressed, 8);
      descriptor.writeUInt32LE(size, 12);
    }
    yield descriptor;
    offset += compressed + descriptor.length;

    const far = start >= MAX_32;
    const extra = zip64Extra([...(large ? [size, compressed] : []), ...(far ? [start] : [])]);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(large || far ? 45 : 20, 4); // version made by
    header.writeUInt16LE(large || far ? 45 : 20, 6); // version needed
    header.writeUInt16LE(0x0808, 8);
    header.writeUInt16LE(8, 10);
    header.writeUInt16LE(time, 12);
    header.writeUInt16LE(date, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(large ? MAX_32 : compressed, 20);
    header.writeUInt32LE(large ? MAX_32 : size, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt16LE(extra.length, 30);
    // comment, disk, internal and external attributes stay zero
    header.writeUInt32LE(far ? MAX_32 : start, 42);
    central.push(header, name, extra);
    count++;
  }

  const directory = Buffer.concat(central);
  yield directory;

  if (count >= MAX_16 || offset >= MAX_32 || directory.length >= MAX_32) {
    const end64 = Buffer.alloc(56 + 20);
    end64.writeUInt32LE(0x06064b50, 0);
    end64.writeBigUInt64LE(44n, 4); // bytes of this record after this field
    end64.writeUInt16LE(45, 12);
    end64.writeUInt16LE(45, 14);
    end64.writeBigUInt64LE(BigInt(count), 24);
    end64.writeBigUInt64LE(BigInt(count), 32);
    end64.writeBigUInt64LE(BigInt(directory.length), 40);
    end64.writeBigUInt64LE(BigInt(offset), 48);
    // Its locator: where the record above starts, on the only disk.
    end64.writeUInt32LE(0x07064b50, 56);
    end64.writeBigUInt64LE(BigInt(offset + directory.length), 64);
    end64.writeUInt32LE(1, 72);
    yield end64;
  }

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Math.min(count, MAX_16), 8);
  end.writeUInt16LE(Math.min(count, MAX_16), 10);
  end.writeUInt32LE(Math.min(directory.length, MAX_32), 12);
  end.writeUInt32LE(Math.min(offset, MAX_32), 16);
  yield end;
}

/** The zip64 extra field holding `values`, in the order the format fixes; empty for none. */
function zip64Extra(values: number[]): Buffer {
  if (values.length === 0) return Buffer.alloc(0);
  const extra = Buffer.alloc(4 + values.length * 8);
  extra.writeUInt16LE(0x0001, 0);
  extra.writeUInt16LE(values.length * 8, 2);
  values.forEach((value, i) => extra.writeBigUInt64LE(BigInt(value), 4 + i * 8));
  return extra;
}

/** A date as the two 16-bit MS-DOS fields a zip stores it in. */
function dosDateTime(at: Date): { time: number; date: number } {
  const year = Math.max(1980, at.getFullYear());
  return {
    time: (at.getHours() << 11) | (at.getMinutes() << 5) | Math.floor(at.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate(),
  };
}
