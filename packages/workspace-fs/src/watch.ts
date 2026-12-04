import { watch, type FSWatcher } from "node:fs";
import { lstat } from "node:fs/promises";
import { join, sep } from "node:path";
import type { Handlers } from "@ucch/node-link";
import { jail } from "./jail.js";

/**
 * `fs.watch` on the node (plan10 B4, C6.3): a recursive watch of one folder,
 * whose changes go to main as `fs.changes` events. Paths are relative to the
 * watched folder, `/`-separated, the shape `@parcel/watcher` gives main for a
 * local tree, so main's `FileWatcher` treats both alike.
 *
 * Node's own recursive watcher, debounced the way main's is (150 ms): no
 * native dependency on the node. A rename event is resolved to added or
 * deleted by looking at the path once the burst settles.
 */

export type WatchChange = { path: string; type: "create" | "update" | "delete" };
export interface WatchBatch {
  watchId: string;
  events: WatchChange[];
}

/** Folders whose churn says nothing: the same list main ignores. */
const IGNORED = [/(^|\/)node_modules(\/|$)/, /(^|\/)\.next(\/|$)/, /(^|\/)vendor(\/|$)/, /(^|\/)dist(\/|$)/, /(^|\/)\.agent\/cache(\/|$)/, /^\.git\/objects(\/|$)/, /^\.git\/logs(\/|$)/, /\.lock$/];

export function ignoredWatchPath(path: string): boolean {
  return IGNORED.some((r) => r.test(path));
}

export interface WatchOptions {
  emit(batch: WatchBatch): void;
  burstMs?: number;
  /** For tests. */
  watchFn?: typeof watch;
}

export function watchHandlers(root: string, options: WatchOptions): Handlers & { close(): void } {
  const watchers = new Map<string, { watcher: FSWatcher; timer: NodeJS.Timeout | null; pending: Map<string, "rename" | "change"> }>();
  const flush = async (watchId: string, dir: string) => {
    const w = watchers.get(watchId);
    if (!w) return;
    w.timer = null;
    const batch = [...w.pending];
    w.pending.clear();
    const events: WatchChange[] = [];
    for (const [path, kind] of batch) {
      const exists = await lstat(join(dir, path)).then(() => true, () => false);
      events.push({ path, type: !exists ? "delete" : kind === "rename" ? "create" : "update" });
    }
    if (events.length) options.emit({ watchId, events });
  };
  const handlers: Handlers = {
    "fs.watch": async (p: { path: string; watchId: string }) => {
      if (watchers.has(p.watchId)) return {};
      const dir = await jail(root, p.path);
      const watcher = (options.watchFn ?? watch)(dir, { recursive: true, persistent: false }, (kind, name) => {
        if (!name) return;
        const path = String(name).split(sep).join("/");
        if (ignoredWatchPath(path)) return;
        const w = watchers.get(p.watchId);
        if (!w) return;
        const prev = w.pending.get(path);
        w.pending.set(path, prev === "rename" ? "rename" : (kind as "rename" | "change"));
        if (!w.timer) w.timer = setTimeout(() => void flush(p.watchId, dir), options.burstMs ?? 150);
      });
      watcher.on("error", () => {
        watchers.get(p.watchId)?.watcher.close();
        watchers.delete(p.watchId);
      });
      watchers.set(p.watchId, { watcher, timer: null, pending: new Map() });
      return {};
    },
    "fs.unwatch": async (p: { watchId: string }) => {
      const w = watchers.get(p.watchId);
      if (w) {
        w.watcher.close();
        if (w.timer) clearTimeout(w.timer);
        watchers.delete(p.watchId);
      }
      return {};
    },
  };
  return Object.assign(handlers, {
    close() {
      for (const w of watchers.values()) {
        w.watcher.close();
        if (w.timer) clearTimeout(w.timer);
      }
      watchers.clear();
    },
  });
}
