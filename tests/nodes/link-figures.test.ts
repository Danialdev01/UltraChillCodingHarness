import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NODE_FEATURES } from "../../packages/protocol/src/index.js";
import { loadOrCreateIdentity } from "../../apps/headless/src/identity.js";
import { MainLink } from "../../apps/headless/src/link.js";
import { procHandlers } from "../../apps/headless/src/services/proc.js";
import { NodeRegistry } from "../../apps/server/src/nodes/registry.js";
import { MemoryNodeStore } from "../../apps/server/src/nodes/store.js";
import { faultLink, upgradeServer, type FaultLink } from "./fault-link.js";

/**
 * The link's figures in plan17's "Performance targets", with the timings it
 * ships with. Real waiting, so only when asked for:
 *
 *   UCCH_MEASURE=1 pnpm exec vitest run tests/nodes/link-figures.test.ts
 */
const SCRIPT = "let i=0;setInterval(()=>{console.log(Date.now());if(++i===300)process.exit(0)},20)";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const share = (values: number[], of: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * of) - 1]!;
const p95 = (values: number[]) => share(values, 0.95);

describe.runIf(process.env.UCCH_MEASURE).concurrent("the link, measured", () => {
  let dir: string;
  let registry: NodeRegistry;
  let http: Awaited<ReturnType<typeof upgradeServer>>;
  let store: MemoryNodeStore;
  const links: MainLink[] = [];
  const proxies: FaultLink[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "ucch-figures-"));
    store = new MemoryNodeStore();
    registry = new NodeRegistry({ store, mainVersion: "0" });
    http = await upgradeServer((request, socket, head) => registry.handleUpgrade(request, socket as never, head));
  });
  afterAll(async () => {
    for (const l of links) l.stop();
    registry.close();
    for (const p of proxies) await p.close();
    await http.close();
    await rm(dir, { recursive: true, force: true });
  });

  const nodes = (name: string, count: number, proxy: FaultLink) =>
    Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const home = join(dir, `${name}-${i}`);
        const identity = await loadOrCreateIdentity(home);
        const { token } = (await store.createJoinToken({ name: `${name}-${i}`, availability: "always_on", labels: [], createdBy: "a", ttlMs: 60_000 }))!;
        const { id } = (await store.joinWithToken(token, { publicKey: identity.publicKey, hostname: "h", os: "linux", arch: "x64", version: "0", capabilities: [] }))!;
        const seen = { id, up: 0, down: 0 };
        await new Promise<void>((resolve, reject) => {
          const link = new MainLink({
            mainUrl: proxy.url,
            name,
            identity: { ...identity, nodeId: id },
            joinToken: null,
            capabilities: Object.values(NODE_FEATURES),
            channel: { handlers: procHandlers({ root: home, runRoot: join(home, "runs"), bridgeSocket: null, maxRuns: 4 }) },
            onJoined: async () => {},
            onReady: () => {
              seen.up = performance.now();
              resolve();
            },
            onDown: () => void (seen.down = performance.now()),
            onRevoked: async () => {},
          });
          links.push(link);
          link.start().catch(reject);
        });
        return seen;
      }),
    );
  const through = async () => {
    const proxy = await faultLink(http.port);
    proxies.push(proxy);
    return proxy;
  };

  for (const [seconds, limit] of [[5, 3_000], [120, 10_000]] as const) {
    it(`100 links are back after a cut of ${seconds} s`, async () => {
      const proxy = await through();
      const seen = await nodes(`cut${seconds}`, 100, proxy);
      proxy.block();
      await wait(seconds * 1000);
      const restored = performance.now();
      proxy.restore();
      while (seen.some((s) => s.up < restored)) await wait(20);
      const took = seen.map((s) => s.up - restored);
      console.log(`cut of ${seconds} s: back 95 % within ${Math.round(p95(took))} ms, all within ${Math.round(Math.max(...took))} ms`);
      expect(p95(took)).toBeLessThan(limit);
    }, 180_000);
  }

  it("20 nodes notice a dead link", async () => {
    const proxy = await through();
    const seen = await nodes("dead", 20, proxy);
    await wait(2_000);
    const at = performance.now();
    proxy.freeze();
    while (seen.some((s) => !s.down)) await wait(20);
    const took = seen.map((s) => s.down - at);
    console.log(`dead link noticed 95 % within ${Math.round(p95(took))} ms, all within ${Math.round(Math.max(...took))} ms`);
    // From the last answer; the probe after it can be a whole interval away.
    expect(Math.max(...took)).toBeLessThan(26_500);
  }, 60_000);

  for (const delay of [0, 50, 150]) {
    it(`a line of output with ${delay} ms each way`, async () => {
      const proxy = await through();
      const [node] = await nodes(`line${delay}`, 1, proxy);
      while (!registry.channel(node!.id)) await wait(10);
      proxy.delay(delay);
      const call = registry.channel(node!.id)!.open(
        "proc.spawn",
        { argv: [process.execPath, "-e", SCRIPT], cwd: ".", env: { PATH: process.env.PATH! }, runId: `r${delay}` },
        { deadlineMs: 0 },
      );
      call.input.end();
      const lateness = async (stream: AsyncIterable<Buffer>, off: number) => {
        const late: number[] = [];
        let text = "";
        for await (const chunk of stream) {
          const now = Date.now();
          text += chunk.toString();
          const lines = text.split("\n");
          text = lines.pop()!;
          for (const l of lines) late.push(now - Number(l) - off);
        }
        return late;
      };
      // The same process beside it with no link: what this machine's own load adds.
      const beside = spawn(process.execPath, ["-e", SCRIPT], { stdio: ["ignore", "pipe", "ignore"] });
      const [late, control] = await Promise.all([lateness(call.out, delay), lateness(beside.stdout, 0)]);
      console.log(`a line with ${delay} ms each way: ${share(late, 0.5)} ms on top at 50 %, ${p95(late)} at 95 %; without a link ${share(control, 0.5)} and ${p95(control)}`);
      expect(late).toHaveLength(300);
      // The slowest lines are the machine's doing as much as the link's: those are printed, not judged.
      expect(share(late, 0.5)).toBeLessThan(20);
    }, 60_000);
  }
});
