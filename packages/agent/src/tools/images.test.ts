import { describe, expect, it } from "vitest";
import type { DomainEvent } from "@ucch/protocol";
import { hostToolsFor, toolsFor } from "../registry.js";
import type { ImageGenerator, ToolContext } from "../tool.js";
import { imageGenerate } from "./images.js";

const ids = {
  projectId: "33333333-3333-3333-3333-333333333333",
  threadId: "44444444-4444-4444-4444-444444444444",
  turnId: "55555555-5555-5555-5555-555555555555",
  toolUseId: "call_img",
};

function context(images: ImageGenerator | undefined, emitted: DomainEvent[]): ToolContext {
  return {
    ...ids,
    signal: new AbortController().signal,
    async emit(event: DomainEvent) {
      emitted.push(event);
    },
    ...(images ? { images } : {}),
  } as unknown as ToolContext;
}

describe("image_generate", () => {
  it("is offered only where the server binds a generator, and only on presets that write", () => {
    const images: ImageGenerator = async () => ({ content: "ok" });
    const names = (preset: Parameters<typeof toolsFor>[0], bound: boolean) =>
      toolsFor(preset, bound ? { images } : {}).map((tool) => tool.name);
    expect(names("standard", false)).not.toContain("image_generate");
    expect(names("standard", true)).toContain("image_generate");
    expect(names("documentation", true)).toContain("image_generate");
    expect(names("readonly", true)).not.toContain("image_generate");
    expect(names("research", true)).not.toContain("image_generate");
    expect(names("minimal", true)).not.toContain("image_generate");
    // OMP borrows it as a host tool, in place of its own generate_image.
    expect(hostToolsFor("standard", { images }).map((tool) => tool.name)).toContain("image_generate");
  });

  it("asks the bound generator, reports progress on the call, and announces the file", async () => {
    const emitted: DomainEvent[] = [];
    const seen: unknown[] = [];
    const images: ImageGenerator = async (request, context) => {
      seen.push(request);
      context.onProgress?.(0.5, "Generating");
      return { content: "Generated the picture and saved it to .ucch/generated-images/t/cat-1.png", display: { path: ".ucch/generated-images/t/cat-1.png" } };
    };
    const result = await imageGenerate.run(
      { prompt: "  a cat smiling  ", aspect_ratio: "16:9", reference_image: null },
      context(images, emitted),
    );
    await new Promise((resolve) => setImmediate(resolve));

    expect(result.isError).toBeFalsy();
    expect(seen).toEqual([{ prompt: "a cat smiling", aspectRatio: "16:9", referenceImage: null }]);
    const progress = emitted.filter((event) => event.type === "agent.tool_progress");
    expect(progress.map((event) => event.type === "agent.tool_progress" && [event.toolUseId, event.progress, event.stage])).toEqual([
      ["call_img", 0.02, "Starting"],
      ["call_img", 0.5, "Generating"],
    ]);
    expect(emitted).toContainEqual({ type: "file.changed", projectId: ids.projectId, path: ".ucch/generated-images/t/cat-1.png", change: "added" });
  });

  it("refuses an empty prompt and says when no generator is bound", async () => {
    const emitted: DomainEvent[] = [];
    const images: ImageGenerator = async () => ({ content: "should not run" });
    expect((await imageGenerate.run({ prompt: "   ", aspect_ratio: null, reference_image: null }, context(images, emitted))).isError).toBe(true);
    const unbound = await imageGenerate.run({ prompt: "a cat", aspect_ratio: null, reference_image: null }, context(undefined, emitted));
    expect(unbound).toMatchObject({ isError: true, content: expect.stringMatching(/not available/) });
  });

  it("passes a generator failure through as the tool's error", async () => {
    const images: ImageGenerator = async () => ({ content: "The OpenRouter key has no credit left for image generation.", isError: true });
    const emitted: DomainEvent[] = [];
    const result = await imageGenerate.run({ prompt: "a cat", aspect_ratio: null, reference_image: null }, context(images, emitted));
    expect(result).toMatchObject({ isError: true, content: expect.stringMatching(/no credit/) });
    expect(emitted.some((event) => event.type === "file.changed")).toBe(false);
  });
});
