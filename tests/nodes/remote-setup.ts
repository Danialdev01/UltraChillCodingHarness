import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { relative, sep } from "node:path";
import { LinkChannel, memoryTransportPair } from "../../packages/node-link/src/index.js";
import { fsHandlers, setStorageRouter, watchHandlers } from "../../packages/workspace-fs/src/index.js";
import { gitHandlers } from "../../apps/headless/src/services/git.js";
import { procHandlers } from "../../apps/headless/src/services/proc.js";

/**
 * Runs a test file with every path under the temp folder routed over a node
 * link (plan10 B4's check): the node serves the same folder, so the tests'
 * own assertions on disk still hold, but every `fs` call the services make
 * and every git command crosses the wire and the jail first.
 *
 * `pnpm vitest run -c vitest.remote.config.ts`
 */
const root = realpathSync(tmpdir());
const [a, b] = memoryTransportPair();
const channel = new LinkChannel(a, { defaultDeadlineMs: 120_000 });
let routed = 0;
const watches = watchHandlers(root, { emit: (batch) => nodeSide.event("fs.changes", batch) });
const nodeSide: LinkChannel = new LinkChannel(b, { handlers: { ...fsHandlers(root), ...gitHandlers(root), ...watches, ...procHandlers({ root, runRoot: `${root}/ucch-remote-runs`, bridgeSocket: null, maxRuns: 64 }) }, maxConcurrent: 1024 });

setStorageRouter(async (path) => {
  let real = path;
  if (!real.startsWith(root + sep)) {
    const raw = tmpdir();
    if (!real.startsWith(raw + sep)) return null;
    real = root + real.slice(raw.length);
  }
  routed++;
  return { channel, rel: relative(root, real).split(sep).join("/"), generation: 1, nodeId: "test-node", workspaceId: "w" };
});

(globalThis as { __remoteRouted?: () => number }).__remoteRouted = () => routed;

import { afterAll } from "vitest";
afterAll(() => {
  // A suite that sent nothing over the link proved nothing about it.
  if (routed === 0) throw new Error("no path was routed to the node");
  console.log(`[remote-setup] ${routed} paths went over the node link`);
});
