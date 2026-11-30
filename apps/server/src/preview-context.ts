import type { PreviewContext } from "@ucch/protocol";
import { PreviewGateway } from "./preview.js";

/** Where a dev server binds on this machine: the gateway proxies to the same two. */
const LOOPBACK = ["127.0.0.1", "::1"];

export interface PreviewProjectRow {
  hash: string;
  previewPort: number | null;
  previewStaticDir?: string | null;
}

/**
 * The project's live dev server, as a turn is told about it, or null when
 * none is serving. Only a dev server on a port counts: a static site is
 * served by the gateway behind the person's cookie, where the agent's
 * browser cannot follow.
 *
 * The agent is given `localhost`: the browser policy allows loopback and it
 * needs no preview ticket, while the public address does. Chromium tries
 * both 127.0.0.1 and ::1 for it, as a dev server may bind either.
 */
export async function previewContextFor(
  project: PreviewProjectRow,
  publicUrl: ((hash: string, port: number) => string | null) | undefined,
  probe: (port: number) => Promise<string | null> = (port) => PreviewGateway.reachable(LOOPBACK, port),
): Promise<PreviewContext | null> {
  const port = project.previewPort;
  if (!port || project.previewStaticDir != null) return null;
  const host = await probe(port).catch(() => null);
  if (!host) return null;
  return { localUrl: `http://localhost:${port}`, publicUrl: publicUrl?.(project.hash, port) ?? null };
}
