import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { NodeCallError, type Handlers } from "@ucch/node-link";
import { BackupFileName } from "@ucch/protocol";

/**
 * Backups kept on this node for another server's workspace (plan10 H4):
 * `DATA_DIR/backups/<workspaceId>/<name>.ucchws`. Main decides what goes
 * here and never stores a workspace's only backup on its own node.
 */

const WORKSPACE = /^[A-Za-z0-9-]{1,64}$/;

function pathOf(root: string, workspaceId: string, name: string): string {
  if (!WORKSPACE.test(workspaceId) || !BackupFileName.safeParse(name).success) throw new NodeCallError("EJAIL", "bad backup name");
  return join(root, workspaceId, name);
}

export function backupHandlers(root: string): Handlers {
  return {
    "backup.put": async (p: { workspaceId: string; name: string }, ctx) => {
      const path = pathOf(root, p.workspaceId, p.name);
      await mkdir(join(root, p.workspaceId), { recursive: true, mode: 0o700 });
      const tmp = `${path}.part`;
      const hash = createHash("sha256");
      let size = 0;
      const count = new Transform({
        transform(chunk: Buffer, _e, done) {
          hash.update(chunk);
          size += chunk.length;
          done(null, chunk);
        },
      });
      try {
        await pipeline(Readable.from(ctx.input), count, createWriteStream(tmp, { mode: 0o600 }), { signal: ctx.signal });
        await rename(tmp, path);
      } catch (e) {
        await rm(tmp, { force: true });
        throw e;
      }
      return { size, sha256: hash.digest("hex") };
    },
    "backup.get": async (p: { workspaceId: string; name: string }, ctx) => {
      const path = pathOf(root, p.workspaceId, p.name);
      const info = await stat(path).catch(() => null);
      if (!info) throw new NodeCallError("ENOENT", `no backup ${p.name} on this node`);
      for await (const chunk of createReadStream(path, { signal: ctx.signal })) await ctx.out.write(chunk as Buffer);
      return { size: info.size };
    },
    "backup.rm": async (p: { workspaceId: string; name: string }) => {
      const path = pathOf(root, p.workspaceId, p.name);
      const existed = await stat(path).then(
        () => true,
        () => false,
      );
      await rm(path, { force: true });
      return { removed: existed };
    },
  };
}
