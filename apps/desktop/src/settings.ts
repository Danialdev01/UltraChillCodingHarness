import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * The shell's own settings (`<userData>/settings.json`). Everything else,
 * such as the default harness and model, the git identity and the workspace
 * preferences, comes from the account once the device is signed in (plan14 §1).
 */
export interface ShellSettings {
  /** Main's origin, as the person entered it (connect.ts); null until they have. */
  mainUrl: string | null;
  /** Set once a sign-in is approved. */
  device: { nodeId: string; name: string; wsUrl: string } | null;
  /** Start at login, minimised to the tray. */
  autostart: boolean;
  /** Where new projects go: `~/UCCH` or `%USERPROFILE%\UCCH`. */
  projectsDir: string | null;
  /** The view last open: the account on main, as in a browser, or this computer's local runtime. */
  view: "account" | "local";
  /** The cloud account this computer's projects belong to: the first to sign in. */
  owner: string | null;
  /** The cloud account signed in now, as far as is known; null once signed out. */
  signedInAs: string | null;
  /** The person signed this computer out from the web: it is not linked again until they ask. */
  linkPaused: boolean;
}

export function defaultSettings(mainUrl: string | null = null): ShellSettings {
  return { mainUrl, device: null, autostart: true, projectsDir: null, view: "account", owner: null, signedInAs: null, linkPaused: false };
}

export function parseSettings(value: unknown, fallbackMain: string | null = null): ShellSettings {
  const v = (value ?? {}) as Partial<ShellSettings>;
  const d = v.device as ShellSettings["device"] | undefined;
  return {
    mainUrl: typeof v.mainUrl === "string" && /^https?:\/\//.test(v.mainUrl) ? v.mainUrl.replace(/\/+$/, "") : fallbackMain,
    device: d && typeof d.nodeId === "string" && typeof d.wsUrl === "string" ? { nodeId: d.nodeId, name: typeof d.name === "string" ? d.name : "", wsUrl: d.wsUrl } : null,
    autostart: typeof v.autostart === "boolean" ? v.autostart : true,
    projectsDir: typeof v.projectsDir === "string" ? v.projectsDir : null,
    view: v.view === "local" ? "local" : "account",
    owner: typeof v.owner === "string" ? v.owner : null,
    signedInAs: typeof v.signedInAs === "string" ? v.signedInAs : null,
    linkPaused: v.linkPaused === true,
  };
}

export async function loadSettings(file: string, fallbackMain: string | null = null): Promise<ShellSettings> {
  try {
    return parseSettings(JSON.parse(await readFile(file, "utf8")), fallbackMain);
  } catch {
    return defaultSettings(fallbackMain);
  }
}

export async function saveSettings(file: string, settings: ShellSettings): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(settings, null, 2), { mode: 0o600 });
  await rename(tmp, file);
}
