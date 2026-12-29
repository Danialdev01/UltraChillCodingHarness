import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HostProcessHost } from "../../packages/providers/src/process.js";
import { RoutedProcessHost } from "../../apps/server/src/nodes/remote-process-host.js";
import { BridgeConnections } from "../../apps/server/src/nodes/bridge.js";
import { BridgeLeases, type Holder, type SpawnFrame } from "../../apps/server/src/bridge-leases.js";
import { TurnScheduler } from "../../apps/server/src/turn-scheduler.js";
import { BridgeRelay } from "../../apps/headless/src/bridge-relay.js";
import { createHarness, type Harness, type HarnessNode } from "./harness.js";

/** Plan10 B6: an OMP bridge on a node reaches main's scheduler, as a local one does. */

const W = "88888888-8888-4888-8888-888888888881";
const P = "88888888-8888-4888-8888-888888888882";
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" };

/** What `omp-bridge` does for a spawn: one JSON line out, one back. */
const CLIENT = String.raw`
const net = require("net");
const s = net.connect(process.env.UCCH_SCHEDULER_SOCK);
let got = "";
s.on("data", (d) => (got += d));
s.on("end", () => { process.stdout.write(got.trim()); });
s.write(JSON.stringify({ type: "spawn", token: process.env.UCCH_BRIDGE_TOKEN, description: "Look", task: process.env.TASK }) + "\n");
`;

let h: Harness;
let vps: HarnessNode;
let leases: BridgeLeases;
let relay: BridgeRelay;
let host: RoutedProcessHost;
let scratch: string;
const spawned: { holder: Holder; frame: SpawnFrame }[] = [];

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "ucch-bridge-"));
  const mainSocket = join(scratch, "omp-scheduler.sock");
  leases = new BridgeLeases(new TurnScheduler({ cliPerUser: 2, cliTotal: 5, nativeTotal: 5, ompTotal: 5 }));
  leases.setSpawner(async (holder, frame) => {
    spawned.push({ holder, frame });
    return { text: `subagent did: ${frame.task}` };
  });
  await leases.listen(mainSocket);
  const bridges = new BridgeConnections(mainSocket);
  h = await createHarness({ handlers: (nodeId) => bridges.handlers(nodeId) });
  vps = await h.addNode("vps-1");
  h.store.addWorkspace(W, { primaryNodeId: vps.id }, { projects: [P] });
  await mkdir(join(vps.node.config.workspaceRoot, P), { recursive: true });
  relay = new BridgeRelay(() => ({ channel: vps.node.channel, features: vps.node.mainFeatures }));
  await relay.listen(vps.node.bridgeSocket);
  host = new RoutedProcessHost({ local: new HostProcessHost(), credsRoot: h.credsRoot, bridgeSocket: mainSocket });
});

afterAll(async () => {
  await relay.close();
  await leases.close();
  await h.close();
  await rm(scratch, { recursive: true, force: true });
});

describe("OMP bridge relay (plan10 B6)", () => {
  it("a spawn asked for on a node reaches main's scheduler under the turn's lease and answers", async () => {
    const lease = leases.register({ ownerId: "u1", threadId: "t1" });
    const result = await host.run({
      argv: [process.execPath, "-e", CLIENT],
      cwd: join(h.mainRoot, P),
      env: { ...env, UCCH_SCHEDULER_SOCK: join(scratch, "omp-scheduler.sock"), UCCH_BRIDGE_TOKEN: lease.token, TASK: "read the README" },
    });
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ type: "result", text: "subagent did: read the README" });
    expect(spawned).toEqual([{ holder: { ownerId: "u1", threadId: "t1" }, frame: { description: "Look", task: "read the README" } }]);
    lease.revoke();
  });

  it("refuses a token no turn holds, as main's socket does", async () => {
    const result = await host.run({
      argv: [process.execPath, "-e", CLIENT],
      cwd: join(h.mainRoot, P),
      env: { ...env, UCCH_SCHEDULER_SOCK: join(scratch, "omp-scheduler.sock"), UCCH_BRIDGE_TOKEN: "stale", TASK: "x" },
    });
    expect(JSON.parse(result.stdout)).toMatchObject({ type: "refused" });
  });
});
