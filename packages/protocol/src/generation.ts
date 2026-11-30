/**
 * Pictures the agents make (`image_generate`), as every harness and the
 * chat agree on them. Zod-free: the browser reads these from
 * `@ucch/protocol/plain`.
 */

/** The tool's name on every harness: native and OMP as is, Claude Code as `mcp__omp__image_generate`. */
export const IMAGE_GENERATE_TOOL = "image_generate";

/** Shapes a picture can be asked for in. Image models that take a shape accept these. */
export const IMAGE_ASPECT_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"] as const;
export type ImageAspectRatio = (typeof IMAGE_ASPECT_RATIOS)[number];

/**
 * Where a generated picture is saved in the session's checkout: the folder
 * Codex's own image generation already uses, so the chat and the file
 * browser find every harness's pictures in one place.
 */
export const GENERATED_IMAGES_DIR = ".ucch/generated-images";

/** The longest prompt sent to an image model. */
export const IMAGE_PROMPT_MAX = 4_000;

/**
 * What a harness without a picture model of its own is told. One line in
 * the instructions; the tool's own description carries the detail.
 */
export const IMAGE_TOOL_GUIDE =
  "When the person asks for a picture -- generate, draw, design or illustrate an image, photo, logo, icon or artwork -- call image_generate with a detailed visual prompt. " +
  "Do not hand-write SVG or code for it unless they ask for that. The chat shows the picture under the call while it is made, so do not embed it again; say in a sentence what you made.";
