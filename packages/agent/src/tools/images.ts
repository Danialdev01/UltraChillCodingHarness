import { IMAGE_ASPECT_RATIOS, IMAGE_GENERATE_TOOL, IMAGE_PROMPT_MAX } from "@ucch/protocol/plain";
import { z } from "zod/v4";
import { defineTool, type ToolResult } from "../tool.js";

/**
 * `image_generate`: a picture from a description, saved in the session's
 * checkout and shown in the chat under the call.
 *
 * The tool is a thin edge: the server binds `ctx.images` with the key that
 * pays and the worktree the file lands in, the same way it binds the code
 * index. What the tool adds is progress -- the chat draws a placeholder
 * with a percentage while the call runs -- and the file event, so the file
 * tree shows the picture as soon as it exists.
 */

/** An image model can take a minute on a busy day; a reference image adds to it. */
const IMAGE_TIMEOUT_MS = 180_000;

export const imageGenerate = defineTool({
  name: IMAGE_GENERATE_TOOL,
  description:
    "Generate a picture from a text description -- a photo, illustration, logo, icon, artwork, mockup -- and show it to the person in the chat. " +
    "Use it whenever they ask you to generate, create, draw, design or illustrate an image; do not hand-write SVG or code instead unless they ask for that. " +
    "Write a detailed visual prompt: subject, setting, style, lighting, composition, colours, and any text that must appear (quoted). " +
    "reference_image edits or restyles a picture already in the workspace. The result names the saved file; the chat already shows it, so do not embed it again.",
  permission: "write",
  // Independent of every other call: it writes one new, uniquely named file.
  executionMode: "safe",
  inputSchema: z.strictObject({
    prompt: z.string().describe("What the picture shows, in detail."),
    aspect_ratio: z
      .enum(IMAGE_ASPECT_RATIOS)
      .nullable()
      .describe("The picture's shape. Null for square (1:1)."),
    reference_image: z
      .string()
      .nullable()
      .describe("A PNG, JPEG or WebP in the workspace to edit or restyle, relative to its root. Null makes a new picture."),
  }),
  timeoutMs: IMAGE_TIMEOUT_MS,
  async run(input, ctx): Promise<ToolResult> {
    if (!ctx.images) {
      return { content: "Image generation is not available on this server.", isError: true };
    }
    const prompt = input.prompt.trim();
    if (!prompt) return { content: "prompt is empty: describe the picture.", isError: true };
    if (prompt.length > IMAGE_PROMPT_MAX) {
      return { content: `prompt is over ${IMAGE_PROMPT_MAX} characters. Shorten it.`, isError: true };
    }
    // Best effort and never awaited in the hot path: a dropped reading only
    // leaves the card on its own estimate.
    const progress = (value: number, stage: string) => {
      void ctx
        .emit({
          type: "agent.tool_progress",
          threadId: ctx.threadId,
          turnId: ctx.turnId,
          toolUseId: ctx.toolUseId,
          progress: Math.min(1, Math.max(0, value)),
          stage,
        })
        .catch(() => {});
    };
    progress(0.02, "Starting");
    const result = await ctx.images(
      { prompt, aspectRatio: input.aspect_ratio ?? null, referenceImage: input.reference_image?.trim() || null },
      { threadId: ctx.threadId, turnId: ctx.turnId, toolUseId: ctx.toolUseId, signal: ctx.signal, onProgress: progress },
    );
    if (!result.isError && result.display?.path) {
      await ctx
        .emit({ type: "file.changed", projectId: ctx.projectId, path: result.display.path, change: "added" })
        .catch(() => {});
    }
    return result;
  },
});
