/**
 * Moving a project between Cloud, Sync and Native (plan14 §2).
 *
 * | From → to     | Action                  |
 * | ------------- | ----------------------- |
 * | native → sync | Turn on cloud sync      |
 * | sync → native | Detach                  |
 * | cloud → sync  | Clone to this device    |
 * | sync → cloud  | Remove from this device (the last clone) |
 *
 * Native → cloud is "Turn on cloud sync" followed by "Remove from this device".
 * Pure: given where a project is and which devices hold a clone, says what
 * an action changes, or why it may not.
 */

export type ProjectLocation = "cloud" | "sync" | "native";
export type ModeAction = "enable" | "clone" | "detach" | "remove";

/** Main keeps a detached project's copy this long before deleting it. */
export const DETACH_ARCHIVE_MS = 30 * 24 * 60 * 60 * 1000;

export interface ModeState {
  location: ProjectLocation;
  /** For a Native project, the device that made it. */
  homeNodeId: string | null;
  /** Devices holding a clone of a Sync project. */
  devices: readonly string[];
}

export type ModeRefusal = "wrong-mode" | "not-home-device" | "already-cloned" | "not-cloned";

export interface ModeChange {
  next: ModeState;
  /** Add (true) or drop (false) the device's `project_devices` row. */
  device: { nodeId: string; add: boolean } | null;
  /** Upload a snapshot and the device's threads (Turn on cloud sync). */
  uploadSnapshot: boolean;
  /** The device downloads a snapshot (Clone to this device). */
  downloadSnapshot: boolean;
  /** Archive main's copy, deleted after `DETACH_ARCHIVE_MS` (Detach). */
  archiveMain: boolean;
}

export function planModeChange(state: ModeState, action: ModeAction, nodeId: string): { ok: true; change: ModeChange } | { ok: false; reason: ModeRefusal } {
  const has = state.devices.includes(nodeId);
  const base = { uploadSnapshot: false, downloadSnapshot: false, archiveMain: false };
  switch (action) {
    case "enable":
      if (state.location !== "native") return { ok: false, reason: "wrong-mode" };
      if (state.homeNodeId && state.homeNodeId !== nodeId) return { ok: false, reason: "not-home-device" };
      return { ok: true, change: { ...base, next: { location: "sync", homeNodeId: null, devices: [nodeId] }, device: { nodeId, add: true }, uploadSnapshot: true } };
    case "clone":
      if (state.location === "native") return { ok: false, reason: "wrong-mode" };
      if (has) return { ok: false, reason: "already-cloned" };
      return { ok: true, change: { ...base, next: { location: "sync", homeNodeId: null, devices: [...state.devices, nodeId] }, device: { nodeId, add: true }, downloadSnapshot: true } };
    case "remove": {
      if (state.location !== "sync") return { ok: false, reason: "wrong-mode" };
      if (!has) return { ok: false, reason: "not-cloned" };
      const devices = state.devices.filter((d) => d !== nodeId);
      return { ok: true, change: { ...base, next: { location: devices.length ? "sync" : "cloud", homeNodeId: null, devices }, device: { nodeId, add: false } } };
    }
    case "detach":
      if (state.location !== "sync") return { ok: false, reason: "wrong-mode" };
      if (!has) return { ok: false, reason: "not-cloned" };
      return { ok: true, change: { ...base, next: { location: "native", homeNodeId: nodeId, devices: [] }, device: { nodeId, add: false }, archiveMain: true } };
  }
}
