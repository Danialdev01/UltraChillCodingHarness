/**
 * The diagrams.net embed protocol, as much of it as a diagram block uses.
 *
 * The editor runs in an `<iframe>` on `embed.diagrams.net` and talks by
 * `postMessage` with JSON strings. This module names the few messages that
 * matter and checks their origin, so the component that hosts the frame is
 * left with a switch rather than a parser.
 */

export const DRAWIO_ORIGIN = "https://embed.diagrams.net";

/**
 * The draw.io server to embed: the one an admin set under Settings → Admin →
 * Integrations (`drawioUrl`), or the public one. A base URL, which may carry
 * a path (`https://example.com/drawio`), without a trailing slash.
 */
export function drawioServer(configured: string | null | undefined): string {
  const value = configured?.trim().replace(/\/+$/, "");
  if (!value) return DRAWIO_ORIGIN;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? value : DRAWIO_ORIGIN;
  } catch {
    return DRAWIO_ORIGIN;
  }
}

/** The origin messages from a server's frame arrive from, and are posted to. */
export function drawioOrigin(server: string = DRAWIO_ORIGIN): string {
  return new URL(server).origin;
}

/**
 * The frame's URL: JSON protocol, minimal chrome, and the app's theme.
 *
 * `file` is for a `.drawio` file open in the file view: it stays open, so
 * there is no Exit, and Save writes the file rather than closing a dialog.
 */
export function drawioEmbedUrl(dark: boolean, server: string = DRAWIO_ORIGIN, mode: "dialog" | "file" = "dialog"): string {
  const query = new URLSearchParams({
    embed: "1",
    proto: "json",
    spin: "1",
    ui: dark ? "dark" : "kennedy",
    libraries: "1",
    saveAndExit: mode === "dialog" ? "1" : "0",
    noSaveBtn: "0",
    noExitBtn: mode === "dialog" ? "0" : "1",
  });
  return `${server}/?${query}`;
}

export type DrawioEvent =
  /** The editor is ready for a `load`. */
  | { event: "init" }
  /** The person pressed save; the host answers with an export. */
  | { event: "save"; xml: string; exit: boolean }
  /**
   * The export the host asked for. `data` is a data URL. `format` names the
   * picture ("svg" even when "xmlsvg" was asked for), so the host reads the
   * data URL's own type rather than this.
   */
  | { event: "export"; format: string; data: string; xml: string }
  /** The person left without saving. */
  | { event: "exit" }
  /** Sent as the diagram changes, when loaded with `autosave`. */
  | { event: "autosave"; xml: string }
  /**
   * A `load` is done; `mermaid` when it was Mermaid that was sent. Then `xml`
   * is the drawing made of it, or `error` says why there is none.
   */
  | { event: "load"; mermaid: boolean; xml: string; error: string | null };

/**
 * One message from the frame, or null for anything that is not one.
 *
 * Null for a wrong origin above all: any page can `postMessage` anything at
 * a window, and only the diagram editor gets to say a diagram was saved.
 */
export function parseDrawioMessage(
  data: unknown,
  origin: string,
  expected: string = DRAWIO_ORIGIN,
): DrawioEvent | null {
  if (origin !== expected || typeof data !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const message = parsed as Record<string, unknown>;
  switch (message.event) {
    case "init":
    case "exit":
      return { event: message.event };
    case "save":
      return typeof message.xml === "string"
        ? { event: "save", xml: message.xml, exit: message.exit === true }
        : null;
    case "autosave":
      return typeof message.xml === "string" ? { event: "autosave", xml: message.xml } : null;
    case "load":
      return {
        event: "load",
        // The reply carries the message it answers.
        mermaid: (message.message as { descriptor?: unknown } | null | undefined)?.descriptor != null,
        xml: typeof message.xml === "string" ? message.xml : "",
        error: typeof message.error === "string" ? message.error : null,
      };
    case "export":
      return typeof message.data === "string" && typeof message.format === "string"
        ? {
            event: "export",
            format: message.format,
            data: message.data,
            xml: typeof message.xml === "string" ? message.xml : "",
          }
        : null;
    default:
      return null;
  }
}

/** Puts a diagram into the editor. Empty xml opens a blank one. */
export function drawioLoadMessage(xml: string): string {
  return JSON.stringify({ action: "load", xml, autosave: 1 });
}

/**
 * Puts Mermaid source into the editor as shapes to edit, in place of what it
 * holds. The editor answers with a `load` event carrying the drawing.
 */
export function drawioLoadMermaidMessage(source: string): string {
  return JSON.stringify({ action: "load", descriptor: { format: "mermaid", data: source }, autosave: 1 });
}

/**
 * Marks the diagram as saved, so the editor stops showing it as modified.
 */
export function drawioSavedMessage(): string {
  return JSON.stringify({ action: "status", modified: false });
}

/**
 * Asks for the diagram as an SVG with the source embedded, which is what the
 * block stores: the picture to show, and the xml to edit again.
 */
export function drawioExportMessage(xml: string): string {
  return JSON.stringify({ action: "export", format: "xmlsvg", xml, spin: "Saving" });
}
