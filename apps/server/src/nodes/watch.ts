import { randomUUID } from "node:crypto";
import { join } from "node:path";
import watcher from "@parcel/watcher";
import { asFsError } from "@ucch/node-link";
import { routeOf } from "@ucch/workspace-fs";
import type { NodeRegistry } from "./registry.js";

/**
 * The `FileWatcher`'s subscribe, routed (plan10 C6.3): a folder of a workspace
 * on `local` is watched by `@parcel/watcher` as before; one on a node is
 * watched there (`fs.watch`), and its changes arrive as `fs.changes` events in
 * the same shape. When the node comes back after a drop, its watches are
 * asked for again.
 */

type Subscribe = typeof watcher.subscribe;
type Callback = Parameters<Subscribe>[1];

interface RemoteWatch {
  nodeId: string;
  rel: string;
  dir: string;
  callback: Callback;
}

export function routedSubscribe(registry: NodeRegistry, local: Subscribe = watcher.subscribe): Subscribe & { active(): number } {
  const watches = new Map<string, RemoteWatch>();

  registry.on((e) => {
    if (e.type === "event" && e.kind === "fs.changes") {
      const batch = e.payload as { watchId?: string; events?: { path: string; type: "create" | "update" | "delete" }[] };
      const w = batch.watchId ? watches.get(batch.watchId) : undefined;
      if (!w || w.nodeId !== e.nodeId || !Array.isArray(batch.events)) return;
      w.callback(null, batch.events.map((ev) => ({ path: join(w.dir, ev.path), type: ev.type })));
    } else if (e.type === "up") {
      for (const [watchId, w] of watches) {
        if (w.nodeId === e.nodeId) void registry.channel(e.nodeId)?.call("fs.watch", { path: w.rel, watchId }).catch(() => {});
      }
    }
  });

  const subscribe = (async (dir, callback, options) => {
    const target = await routeOf(dir).catch((error: unknown) => {
      throw asFsError(error);
    });
    if (!target) return local(dir, callback, options);
    const watchId = randomUUID();
    watches.set(watchId, { nodeId: target.nodeId, rel: target.rel, dir, callback });
    try {
      await target.channel.call("fs.watch", { path: target.rel, watchId });
    } catch (error) {
      watches.delete(watchId);
      throw asFsError(error);
    }
    return {
      unsubscribe: async () => {
        watches.delete(watchId);
        await registry.channel(target.nodeId)?.call("fs.unwatch", { watchId }).catch(() => {});
      },
    };
  }) as Subscribe;
  return Object.assign(subscribe, { active: () => watches.size });
}
