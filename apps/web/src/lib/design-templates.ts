/**
 * Layouts the Design board can drop in: a frame with its parts already
 * placed, in the design file's own terms, so what is inserted is ordinary
 * nodes the person and the AI edit like any others. Neutral greys: a
 * layout is a starting structure, not a palette.
 */
import type { DesignNode } from "@ucch/protocol/plain"

export interface DesignTemplate {
  id: string
  label: string
  description: string
  /** The nodes, with the frame first, placed at `x`,`y`; ids start with `prefix`. */
  build(x: number, y: number, prefix: string): DesignNode[]
}

const INK = "#18181b"
const MUTED = "#71717a"
const BLOCK = "#e4e4e7"
const PANEL = "#f4f4f5"

export const DESIGN_TEMPLATES: readonly DesignTemplate[] = [
  {
    id: "hero",
    label: "Web hero",
    description: "Desktop page: nav, headline, call to action, image",
    build: (x, y, p) => [
      { id: `${p}-frame`, type: "frame", name: "Hero", x, y, w: 1440, h: 900, fill: "#ffffff" },
      { id: `${p}-logo`, type: "text", parent: `${p}-frame`, x: x + 80, y: y + 40, text: "Brand", size: 28, weight: 700, color: INK },
      { id: `${p}-nav`, type: "text", parent: `${p}-frame`, x: x + 980, y: y + 46, w: 380, text: "Product    Pricing    About", size: 18, color: MUTED, align: "end" },
      { id: `${p}-title`, type: "text", parent: `${p}-frame`, x: x + 80, y: y + 260, w: 600, text: "A headline that says what it does", size: 64, weight: 700, color: INK },
      { id: `${p}-sub`, type: "text", parent: `${p}-frame`, x: x + 80, y: y + 520, w: 520, text: "One or two sentences on who it is for and why it matters.", size: 22, color: MUTED },
      { id: `${p}-cta`, type: "rect", parent: `${p}-frame`, x: x + 80, y: y + 640, w: 200, h: 56, fill: INK, radius: 28 },
      { id: `${p}-cta-label`, type: "text", parent: `${p}-frame`, x: x + 80, y: y + 655, w: 200, text: "Get started", size: 20, weight: 600, color: "#ffffff", align: "middle" },
      { id: `${p}-image`, type: "rect", parent: `${p}-frame`, x: x + 780, y: y + 180, w: 580, h: 560, fill: BLOCK, radius: 24 },
    ],
  },
  {
    id: "cards",
    label: "Three cards",
    description: "A section with a title and a three-column grid",
    build: (x, y, p) => [
      { id: `${p}-frame`, type: "frame", name: "Features", x, y, w: 1440, h: 640, fill: "#ffffff" },
      { id: `${p}-title`, type: "text", parent: `${p}-frame`, x: x + 80, y: y + 64, w: 1280, text: "Why people choose it", size: 44, weight: 700, color: INK, align: "middle" },
      ...[0, 1, 2].flatMap((i): DesignNode[] => {
        const cx = x + 80 + i * (400 + 40)
        return [
          { id: `${p}-card-${i + 1}`, type: "rect", parent: `${p}-frame`, x: cx, y: y + 180, w: 400, h: 380, fill: PANEL, radius: 20 },
          { id: `${p}-icon-${i + 1}`, type: "ellipse", parent: `${p}-frame`, x: cx + 40, y: y + 220, w: 64, h: 64, fill: BLOCK },
          { id: `${p}-head-${i + 1}`, type: "text", parent: `${p}-frame`, x: cx + 40, y: y + 320, w: 320, text: `Feature ${i + 1}`, size: 26, weight: 600, color: INK },
          { id: `${p}-body-${i + 1}`, type: "text", parent: `${p}-frame`, x: cx + 40, y: y + 370, w: 320, text: "A short line on what this does for the reader.", size: 18, color: MUTED },
        ]
      }),
    ],
  },
  {
    id: "poster",
    label: "Poster",
    description: "Header, a large image area and a footer band",
    build: (x, y, p) => [
      { id: `${p}-frame`, type: "frame", name: "Poster", x, y, w: 1080, h: 1350, fill: "#ffffff" },
      { id: `${p}-kicker`, type: "text", parent: `${p}-frame`, x: x + 80, y: y + 80, w: 920, text: "EVENT · DATE", size: 24, weight: 600, color: MUTED },
      { id: `${p}-title`, type: "text", parent: `${p}-frame`, x: x + 80, y: y + 130, w: 920, text: "Big poster title", size: 96, weight: 800, color: INK },
      { id: `${p}-image`, type: "rect", parent: `${p}-frame`, x: x + 80, y: y + 400, w: 920, h: 700, fill: BLOCK, radius: 12 },
      { id: `${p}-footer`, type: "rect", parent: `${p}-frame`, x, y: y + 1170, w: 1080, h: 180, fill: INK },
      { id: `${p}-footer-text`, type: "text", parent: `${p}-frame`, x: x + 80, y: y + 1235, w: 920, text: "Venue · website.com", size: 32, color: "#ffffff" },
    ],
  },
  {
    id: "mobile",
    label: "Mobile screen",
    description: "App screen: header, list of rows, tab bar",
    build: (x, y, p) => [
      { id: `${p}-frame`, type: "frame", name: "Mobile", x, y, w: 390, h: 844, fill: "#ffffff" },
      { id: `${p}-title`, type: "text", parent: `${p}-frame`, x: x + 24, y: y + 64, w: 342, text: "Title", size: 34, weight: 700, color: INK },
      ...[0, 1, 2, 3].map((i): DesignNode => ({
        id: `${p}-row-${i + 1}`, type: "rect", parent: `${p}-frame`, x: x + 24, y: y + 140 + i * 96, w: 342, h: 80, fill: PANEL, radius: 16,
      })),
      { id: `${p}-tabs`, type: "rect", parent: `${p}-frame`, x, y: y + 760, w: 390, h: 84, fill: PANEL },
    ],
  },
]
