import { IMAGE_ASPECT_RATIOS, IMAGE_GENERATE_TOOL, IMAGE_PROMPT_MAX } from "@ucch/protocol/plain";
import { z } from "zod";
import { failure } from "../call.js";
import { callCollaboration } from "../spawn.js";
import { tool } from "./tool.js";

/**
 * `image_generate` for Claude Code: the native turn's tool
 * (`packages/agent/src/tools/images.ts`), answered by the server over the
 * scheduler socket. The server holds the OpenRouter key and knows the
 * session's worktree; the bridge only carries the request.
 */

/** An image model can take a minute; the server's own deadline is the turn's. */
const IMAGE_TIMEOUT_MS = 180_000;

export const imageGenerate = tool({
  name: IMAGE_GENERATE_TOOL,
  description:
    "Generate a picture from a text description -- a photo, illustration, logo, icon, artwork, mockup -- and show it to the person in the chat. " +
    "Use it whenever they ask you to generate, create, draw, design or illustrate an image; do not hand-write SVG or code instead unless they ask for that. " +
    "Write a detailed visual prompt: subject, setting, style, lighting, composition, colours, and any text that must appear (quoted). " +
    "reference_image edits or restyles a picture already in the workspace. The result names the saved file; the chat already shows it, so do not embed it again.",
  annotations: { readOnlyHint: false, openWorldHint: true },
  inputSchema: {
    prompt: z.string().min(1).max(IMAGE_PROMPT_MAX).describe("What the picture shows, in detail."),
    aspect_ratio: z.enum(IMAGE_ASPECT_RATIOS).optional().describe("The picture's shape. Omit for square (1:1)."),
    reference_image: z
      .string()
      .max(1024)
      .optional()
      .describe("A PNG, JPEG or WebP in the workspace to edit or restyle, relative to its root. Omit for a new picture."),
  },
  run: async (args, ctx) => {
    const outcome = await callCollaboration(ctx.config, IMAGE_GENERATE_TOOL, args, "image generation needs a UCCH turn", IMAGE_TIMEOUT_MS);
    return "error" in outcome ? failure(outcome.error) : { content: [{ type: "text" as const, text: outcome.text }] };
  },
});
