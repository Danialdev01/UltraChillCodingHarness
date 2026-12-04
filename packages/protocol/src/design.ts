/**
 * Designer mode: the AI designs posters, web pages and other layouts on a
 * board the person edits too (the session's Design view).
 *
 * A design is a file in the worktree, `designs/<name>.design.json`, in the
 * small format below -- not a tldraw snapshot, which is far too intricate
 * for a model to write by hand. Every harness edits it with its ordinary
 * file tools; the Design view maps it onto a tldraw board and writes the
 * person's edits back into the same file. Layouts that need real CSS --
 * typography, a web page, a poster's body -- are `html` nodes: a standalone
 * HTML file shown in a sandboxed frame on the board.
 *
 * Browser-safe: no zod, exported from `@ucch/protocol/plain`. The file is
 * written by models and people alike, so it is read leniently
 * (`parseDesign`): what can be understood is kept, the rest dropped.
 */

/** Where designs live, relative to the worktree root. */
export const DESIGN_DIR = "designs";
/** The suffix that makes a file a design. */
export const DESIGN_EXT = ".design.json";

export const DESIGN_NODE_TYPES = ["frame", "rect", "ellipse", "text", "image", "html", "line"] as const;
export type DesignNodeType = (typeof DESIGN_NODE_TYPES)[number];

/** How a frame arranges its children; `none` leaves them where they are put. */
export const DESIGN_LAYOUTS = ["none", "row", "column", "grid"] as const;
export type DesignLayout = (typeof DESIGN_LAYOUTS)[number];

export const DESIGN_FONTS = ["sans", "serif", "mono", "draw"] as const;
export type DesignFont = (typeof DESIGN_FONTS)[number];

export const DESIGN_ALIGNS = ["start", "middle", "end"] as const;
export type DesignAlign = (typeof DESIGN_ALIGNS)[number];

interface NodeBase {
  /** Unique within the design; stable, so edits on either side line up. */
  id: string;
  x: number;
  y: number;
  /** The frame this node sits in, by id. Absent: on the board itself. */
  parent?: string;
  /** Degrees, clockwise. */
  rotation?: number;
  /** 0..1. */
  opacity?: number;
  /** A human name, shown in the layers. */
  name?: string;
}

export interface DesignFrameNode extends NodeBase {
  type: "frame";
  w: number;
  h: number;
  /** A page, an artboard: what is exported. */
  fill?: string;
  layout?: DesignLayout;
  /** Space between children, px, for a layout. */
  gap?: number;
  /** Space inside the frame's edge, px, for a layout. */
  padding?: number;
  /** Columns, for a `grid` layout. */
  columns?: number;
}

export interface DesignRectNode extends NodeBase {
  type: "rect" | "ellipse";
  w: number;
  h: number;
  /** A CSS colour. Absent: no fill. */
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  /** Corner radius, px; rect only. */
  radius?: number;
}

export interface DesignTextNode extends NodeBase {
  type: "text";
  text: string;
  /** Wrapping width, px. Absent: one line, as wide as it needs. */
  w?: number;
  /** px. */
  size?: number;
  font?: DesignFont;
  weight?: number;
  color?: string;
  align?: DesignAlign;
}

export interface DesignImageNode extends NodeBase {
  type: "image";
  w: number;
  h: number;
  /** A worktree-relative path, or an https URL. */
  src: string;
}

export interface DesignHtmlNode extends NodeBase {
  type: "html";
  w: number;
  h: number;
  /** A worktree-relative path to a standalone .html file. */
  src: string;
}

export interface DesignLineNode extends NodeBase {
  type: "line";
  /** The other end, relative to x/y. */
  dx: number;
  dy: number;
  stroke?: string;
  strokeWidth?: number;
}

export type DesignNode =
  | DesignFrameNode
  | DesignRectNode
  | DesignTextNode
  | DesignImageNode
  | DesignHtmlNode
  | DesignLineNode;

export interface DesignDoc {
  version: 1;
  title: string;
  /** Drawn in order: later nodes on top. */
  nodes: DesignNode[];
}

/** Sizes offered for a new design, and named in the rules. */
export const DESIGN_PRESETS = [
  { id: "poster", label: "Poster", w: 1080, h: 1350 },
  { id: "square", label: "Square post", w: 1080, h: 1080 },
  { id: "story", label: "Story", w: 1080, h: 1920 },
  { id: "a4", label: "A4", w: 794, h: 1123 },
  { id: "desktop", label: "Desktop web", w: 1440, h: 900 },
  { id: "mobile", label: "Mobile web", w: 390, h: 844 },
  { id: "slide", label: "Slide", w: 1920, h: 1080 },
] as const;
export type DesignPreset = (typeof DESIGN_PRESETS)[number];

/** `designs/spring-sale.design.json` from "Spring sale!". */
export function designPath(title: string): string {
  const slug =
    title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "design";
  return `${DESIGN_DIR}/${slug}${DESIGN_EXT}`;
}

export function isDesignPath(path: string): boolean {
  return path.endsWith(DESIGN_EXT);
}

/** A new, empty design: one frame of the preset's size. */
export function emptyDesign(title: string, preset: { w: number; h: number; label: string }): DesignDoc {
  return {
    version: 1,
    title,
    nodes: [{ id: "frame-1", type: "frame", name: preset.label, x: 0, y: 0, w: preset.w, h: preset.h, fill: "#ffffff" }],
  };
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === "string";
const oneOf = <T extends string>(values: readonly T[], v: unknown): T | undefined =>
  values.includes(v as T) ? (v as T) : undefined;

/** Copies the optional fields that are present and of the right kind. */
function pick(raw: Record<string, unknown>, numbers: readonly string[], strings: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of numbers) if (num(raw[key])) out[key] = raw[key];
  for (const key of strings) if (str(raw[key])) out[key] = raw[key];
  return out;
}

function parseNode(raw: unknown, index: number): DesignNode | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const type = oneOf(DESIGN_NODE_TYPES, r.type);
  if (!type) return null;
  const base = {
    id: str(r.id) && r.id ? r.id : `node-${index + 1}`,
    x: num(r.x) ? r.x : 0,
    y: num(r.y) ? r.y : 0,
    ...pick(r, ["rotation", "opacity"], ["parent", "name"]),
  };
  const size = { w: num(r.w) && r.w > 0 ? r.w : 100, h: num(r.h) && r.h > 0 ? r.h : 100 };
  switch (type) {
    case "frame": {
      const layout = oneOf(DESIGN_LAYOUTS, r.layout);
      return { ...base, type, ...size, ...pick(r, ["gap", "padding", "columns"], ["fill"]), ...(layout ? { layout } : {}) };
    }
    case "rect":
    case "ellipse":
      return { ...base, type, ...size, ...pick(r, ["strokeWidth", "radius"], ["fill", "stroke"]) };
    case "text": {
      const font = oneOf(DESIGN_FONTS, r.font);
      const align = oneOf(DESIGN_ALIGNS, r.align);
      return {
        ...base,
        type,
        text: str(r.text) ? r.text : "",
        ...pick(r, ["w", "size", "weight"], ["color"]),
        ...(font ? { font } : {}),
        ...(align ? { align } : {}),
      };
    }
    case "image":
    case "html":
      if (!str(r.src) || !r.src) return null;
      return { ...base, type, ...size, src: r.src };
    case "line":
      return { ...base, type, dx: num(r.dx) ? r.dx : 100, dy: num(r.dy) ? r.dy : 0, ...pick(r, ["strokeWidth"], ["stroke"]) };
  }
}

/**
 * Reads a design file. Throws only when the text is not JSON at all; any
 * object comes back as a design, its unreadable nodes left out and
 * duplicate ids renamed, so a slip by the model never blanks the board.
 */
export function parseDesign(text: string, fallbackTitle = "Untitled design"): DesignDoc {
  const raw: unknown = JSON.parse(text);
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const seen = new Set<string>();
  const nodes: DesignNode[] = [];
  const list = Array.isArray(r.nodes) ? r.nodes : [];
  list.forEach((value, index) => {
    const node = parseNode(value, index);
    if (!node) return;
    let id = node.id;
    for (let n = 2; seen.has(id); n++) id = `${node.id}-${n}`;
    seen.add(id);
    nodes.push({ ...node, id });
  });
  return { version: 1, title: str(r.title) && r.title.trim() ? r.title : fallbackTitle, nodes };
}

/** A design as it is written to disk: stable and readable in a diff. */
export function serializeDesign(doc: DesignDoc): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * What a design turn is told, on every harness. Fixed text, so it never
 * breaks a cached prompt; only design turns carry it.
 */
export const DESIGN_RULES = `This is a design turn (Designer mode). The developer wants something visual designed -- a poster, a social post, a web page or app screen, a slide -- that they will see and edit on the session's Design board, not code changes to the project.

A design is a JSON file at designs/<name>.design.json. Create or edit it with your ordinary file tools. Format:
{"version":1,"title":"Spring sale","nodes":[ ...nodes, drawn in order, later on top... ]}
Every node has "id" (unique, stable -- keep ids when editing), "type", "x", "y" (px, absolute board coordinates, even inside a frame), and optionally "parent" (a frame's id), "name", "rotation" (degrees), "opacity" (0..1). Types:
- "frame": an artboard/page. "w","h", "fill", and optional auto-layout "layout" ("none"|"row"|"column"|"grid"), "gap", "padding", "columns". Start every design with one frame at x 0, y 0 of a fitting size: poster 1080x1350, square post 1080x1080, story 1080x1920, A4 794x1123, desktop web 1440x900, mobile 390x844, slide 1920x1080. Put several frames side by side (100px apart) for variants or pages.
- "rect" / "ellipse": "w","h","fill","stroke","strokeWidth", rect "radius".
- "text": "text", "w" (wrap width), "size" (px), "font" ("sans"|"serif"|"mono"|"draw"), "weight", "color", "align" ("start"|"middle"|"end").
- "image": "w","h","src" -- a worktree path such as designs/assets/hero.png (generate one with image_generate if you have it) or an https URL.
- "html": "w","h","src" -- a standalone .html file (designs/<name>/<part>.html) rendered in a frame of exactly that size. Use it for anything that needs real CSS: rich typography, a web page, a complex poster body. Make it self-contained (inline <style>, fonts from fonts.googleapis.com, images by relative path or https), with html/body exactly the node's size and no scrolling.
- "line": "dx","dy" (the far end, relative to x,y), "stroke","strokeWidth".
Colours are CSS colours. Prefer native nodes for things the developer will want to move and restyle (headlines, buttons, shapes, photos) and html nodes for dense layout. Design with intent: a clear hierarchy, a deliberate palette and type scale, generous spacing, aligned edges.

The developer edits the same file from the board: read it again before changing it, keep their edits and ids, and change only what was asked. When a browser is available, check your work by opening the .html parts and screenshotting them. End with a short note of what you made and the file's path; do not paste the JSON into the chat.`;
