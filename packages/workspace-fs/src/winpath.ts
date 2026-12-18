import { posix, win32 } from "node:path";

/**
 * Path rules at the workspace boundary for a node running natively on
 * Windows (plan14 §5). Paths travel `/`-separated and relative to the
 * workspace root; on Windows `path.win32` reads more into a string than
 * POSIX does, so these refuse everything it would take as something other
 * than a plain relative path:
 *
 * - drive letters, absolute (`C:\x`) or drive-relative (`C:x`, which
 *   `path.win32.isAbsolute` calls relative but resolves against that
 *   drive's current folder);
 * - UNC shares (`\\server\share`) and device namespaces (`\\?\`, `\\.\`);
 * - a `:` anywhere (NTFS alternate data streams: `file::$DATA`);
 * - device names (`CON`, `NUL`, `COM1`, `LPT1.txt`...), which open the device
 *   wherever they appear;
 * - components ending in a dot or space, which Windows strips, so `x.` would
 *   alias `x` past any check made on the name.
 *
 * Backslashes are separators on Windows, as `/` is. On Linux none of this
 * applies and nothing changes: a backslash there is an ordinary character.
 *
 * Containment on Windows compares case-insensitively, as NTFS does.
 */

export type PathPlatform = NodeJS.Platform;

export function pathApi(platform: PathPlatform = process.platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i;

/** Why a relative path is unsafe on Windows, or null when it is fine. */
export function windowsPathProblem(rel: string): string | null {
  if (rel.includes("\0")) return "a NUL byte";
  if (/^[\\/]{2}/.test(rel)) return "a UNC or device path";
  if (/^[A-Za-z]:/.test(rel)) return "a drive letter";
  if (rel.includes(":")) return "a colon (alternate data stream)";
  for (const part of rel.split(/[\\/]/)) {
    if (part === "" || part === "." || part === "..") continue;
    if (DEVICE.test(part)) return `a device name (${part})`;
    if (/[. ]$/.test(part)) return `a name ending in a dot or space (${JSON.stringify(part)})`;
  }
  return null;
}

/** True when `path` is `root` or below it; case-insensitive on Windows. Both must be absolute and normalised. */
export function isInside(root: string, path: string, platform: PathPlatform = process.platform): boolean {
  const sep = pathApi(platform).sep;
  const win = platform === "win32";
  const r = win ? root.toLowerCase() : root;
  const p = win ? path.toLowerCase() : path;
  return p === r || p.startsWith(r.endsWith(sep) ? r : r + sep);
}

/** A path inside a root, written relative to it with `/` separators (how it travels to main), or null when outside. */
export function toPortableRelative(root: string, path: string, platform: PathPlatform = process.platform): string | null {
  const api = pathApi(platform);
  if (!isInside(root, path, platform)) return null;
  const rel = api.relative(root, path);
  return rel === "" ? "." : rel.split(api.sep).join("/");
}
