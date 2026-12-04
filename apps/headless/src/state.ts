import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NodeCallError } from "@ucch/node-link";
import type { NodeMethod } from "@ucch/protocol";

/**
 * What the node remembers about each workspace it holds (plan10 B3, G3): its
 * role there and the generation main last told it. This is the write fence.
 *
 * - A write must name its workspace and carry a generation.
 * - An older generation than the stored one is refused (`ESTALE_GENERATION`):
 *   a call made before a failover that arrives after it.
 * - A newer one is adopted: main is the authority, and a node that missed the
 *   `journal.promote` learns of it here.
 * - A secondary takes no direct writes at all, only `journal.apply`.
 */

export interface Placement {
  role: "primary" | "secondary";
  generation: number;
}

export class PlacementState {
  private placements = new Map<string, Placement>();
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly dir: string | null) {}

  async load(): Promise<void> {
    if (!this.dir) return;
    const text = await readFile(join(this.dir, "placements.json"), "utf8").catch(() => null);
    if (!text) return;
    try {
      const data = JSON.parse(text) as Record<string, Placement>;
      this.placements = new Map(Object.entries(data));
    } catch {
      /* a corrupt file: main sends every placement again on connect */
    }
  }

  get(workspaceId: string): Placement | undefined {
    return this.placements.get(workspaceId);
  }

  all(): Map<string, Placement> {
    return new Map(this.placements);
  }

  set(workspaceId: string, placement: Placement): void {
    const current = this.placements.get(workspaceId);
    // Never move backwards: an old message cannot undo a promotion.
    if (current && current.generation > placement.generation) return;
    this.placements.set(workspaceId, placement);
    this.persist();
  }

  /** Replaces everything with main's view, sent on every connect. */
  replaceAll(list: { workspaceId: string; role: "primary" | "secondary"; generation: number }[]): void {
    this.placements = new Map(list.map((p) => [p.workspaceId, { role: p.role, generation: p.generation }]));
    this.persist();
  }

  delete(workspaceId: string): void {
    this.placements.delete(workspaceId);
    this.persist();
  }

  check(method: NodeMethod, generation: number | undefined, workspaceId: string | undefined): void {
    if (!workspaceId || generation === undefined) {
      throw new NodeCallError("ESTALE_GENERATION", `${method} needs a workspace and a generation`);
    }
    const current = this.placements.get(workspaceId);
    if (current && generation < current.generation) {
      throw new NodeCallError("ESTALE_GENERATION", `${method}: generation ${generation} is older than ${current.generation}`);
    }
    if (method !== "journal.apply" && current?.role === "secondary" && generation <= current.generation) {
      throw new NodeCallError("ESTALE_GENERATION", `${method}: this node holds a secondary copy of the workspace`);
    }
    if (!current || generation > current.generation) this.set(workspaceId, { role: current?.role ?? "primary", generation });
  }

  private persist(): void {
    if (!this.dir) return;
    const dir = this.dir;
    const body = JSON.stringify(Object.fromEntries(this.placements));
    this.saving = this.saving.then(async () => {
      await mkdir(dir, { recursive: true });
      const tmp = join(dir, `placements.json.${process.pid}.tmp`);
      await writeFile(tmp, body, { mode: 0o600 });
      await rename(tmp, join(dir, "placements.json"));
    }).catch(() => {});
  }

  flush(): Promise<void> {
    return this.saving;
  }
}
