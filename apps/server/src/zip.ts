import { crc32, deflateRawSync } from "node:zlib";

/**
 * A .zip written as it goes, for downloading a folder.
 *
 * Small on purpose: one file at a time is read, deflated (or stored, when
 * deflating would not shrink it), and its bytes handed on before the next is
 * read, so a folder is never held in memory whole. No zip64: the caller keeps
 * the archive under 4 GiB and 65,535 entries, which `ZIP_MAX_BYTES` and the
 * tree's own entry cap already do.
 */

/** Uncompressed bytes one archive takes before the rest of a folder is left out. */
export const ZIP_MAX_BYTES = 1024 * 1024 * 1024;

export interface ZipEntry {
  /** The path inside the archive, `/`-separated. */
  name: string;
  /** The file's bytes, or null to leave it out (gone, refused, too large). */
  read: () => Promise<Buffer | null>;
}

export async function* zipStream(entries: Iterable<ZipEntry> | AsyncIterable<ZipEntry>): AsyncGenerator<Buffer> {
  const central: Buffer[] = [];
  let offset = 0;
  let count = 0;
  let total = 0;
  const { time, date } = dosDateTime(new Date());

  for await (const entry of entries) {
    const data = await entry.read().catch(() => null);
    if (!data) continue;
    if (total + data.length > ZIP_MAX_BYTES || count >= 0xffff) break;
    total += data.length;

    const name = Buffer.from(entry.name, "utf8");
    const crc = crc32(data);
    const deflated = deflateRawSync(data);
    const stored = deflated.length >= data.length;
    const body = stored ? data : deflated;
    const method = stored ? 0 : 8;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // names are UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4); // version made by
    header.writeUInt16LE(20, 6); // version needed
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt16LE(time, 12);
    header.writeUInt16LE(date, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(body.length, 20);
    header.writeUInt32LE(data.length, 24);
    header.writeUInt16LE(name.length, 28);
    // extra, comment, disk, internal and external attributes stay zero
    header.writeUInt32LE(offset, 42);
    central.push(header, name);

    yield Buffer.concat([local, name]);
    yield body;
    offset += local.length + name.length + body.length;
    count++;
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  yield directory;
  yield end;
}

/** A date as the two 16-bit MS-DOS fields a zip stores it in. */
function dosDateTime(at: Date): { time: number; date: number } {
  const year = Math.max(1980, at.getFullYear());
  return {
    time: (at.getHours() << 11) | (at.getMinutes() << 5) | Math.floor(at.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate(),
  };
}
