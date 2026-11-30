import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  decodeDataUrl,
  describeGenerated,
  generateImage,
  ImageGenerationError,
  imageRequestBody,
  imageSlug,
  pictureOf,
} from "./image-generation.js";

/** A 1x1 transparent PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const TURN = "55555555-5555-5555-5555-555555555555";

let root: string;
let requests: { url: string; body: Record<string, unknown> | null; auth: string | null }[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ucch-images-"));
  requests = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function fakeFetch(reply: { status?: number; body: unknown }): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    requests.push({
      url: String(url),
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
      auth: new Headers(init?.headers).get("authorization"),
    });
    return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as typeof fetch;
}

const pictureReply = (text: string | null = "Here is your cat.") => ({
  choices: [
    {
      message: {
        role: "assistant",
        content: text,
        images: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG.toString("base64")}` } }],
      },
    },
  ],
});

const base = (over: Partial<Parameters<typeof generateImage>[0]> = {}) => ({
  apiKey: "sk-test",
  model: "google/gemini-2.5-flash-image",
  baseUrl: "https://openrouter.test/api/v1/",
  prompt: "A cat smiling in the sun",
  aspectRatio: null,
  referenceImage: null,
  worktree: root,
  turnId: TURN,
  ...over,
});

describe("generateImage", () => {
  it("asks for image output, saves the picture under .ucch/generated-images/<turn>/, and reports progress", async () => {
    const stages: [number, string][] = [];
    const image = await generateImage(base({
      aspectRatio: "16:9",
      fetch: fakeFetch({ body: pictureReply() }),
      onProgress: (progress, stage) => stages.push([progress, stage]),
    }));

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://openrouter.test/api/v1/chat/completions");
    expect(requests[0]!.auth).toBe("Bearer sk-test");
    expect(requests[0]!.body).toMatchObject({
      model: "google/gemini-2.5-flash-image",
      modalities: ["image", "text"],
      image_config: { aspect_ratio: "16:9" },
    });

    expect(image.path).toMatch(new RegExp(`^\\.ucch/generated-images/${TURN}/a-cat-smiling-in-the-sun-[0-9a-f]{8}\\.png$`));
    expect(image.mediaType).toBe("image/png");
    expect(image.note).toBe("Here is your cat.");
    expect(await readFile(join(root, image.path))).toEqual(PNG);

    const progress = stages.map(([value]) => value);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(stages.at(-1)![1]).toBe("Saving");
  });

  it("keeps every picture: the same prompt twice with different bytes makes two files", async () => {
    const first = await generateImage(base({ fetch: fakeFetch({ body: pictureReply() }) }));
    const other = Buffer.concat([PNG, Buffer.from([0])]);
    const second = await generateImage(base({
      fetch: fakeFetch({ body: { choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${other.toString("base64")}` } }] } }] } }),
    }));
    expect(second.path).not.toBe(first.path);
    expect(await readFile(join(root, first.path))).toEqual(PNG);
  });

  it("sends a workspace picture along for an edit, and refuses one outside the workspace", async () => {
    await writeFile(join(root, "cat.png"), PNG);
    await generateImage(base({ referenceImage: "cat.png", prompt: "add a party hat", fetch: fakeFetch({ body: pictureReply() }) }));
    const content = (requests[0]!.body!.messages as { content: unknown }[])[0]!.content as { type: string; image_url?: { url: string } }[];
    expect(content[1]!.image_url!.url).toBe(`data:image/png;base64,${PNG.toString("base64")}`);

    await expect(generateImage(base({ referenceImage: "../outside.png", fetch: fakeFetch({ body: pictureReply() }) }))).rejects.toThrow(ImageGenerationError);
    await expect(generateImage(base({ referenceImage: "notes.txt", fetch: fakeFetch({ body: pictureReply() }) }))).rejects.toThrow(/PNG, JPEG or WebP/);
  });

  it("will not follow a planted symlink out of the workspace", async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), "ucch-elsewhere-"));
    try {
      await mkdir(join(root, ".ucch"));
      await symlink(elsewhere, join(root, ".ucch", "generated-images"));
      await expect(generateImage(base({ fetch: fakeFetch({ body: pictureReply() }) }))).rejects.toThrow(ImageGenerationError);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it("words the model's refusals and failures for the person", async () => {
    await expect(generateImage(base({ fetch: fakeFetch({ status: 402, body: { error: { message: "Insufficient credits" } } }) }))).rejects.toThrow(/no credit left/);
    await expect(generateImage(base({ fetch: fakeFetch({ status: 401, body: "nope" }) }))).rejects.toThrow(/key was refused/);
    await expect(
      generateImage(base({ fetch: fakeFetch({ body: { choices: [{ message: { content: "I can't draw that." } }] } }) })),
    ).rejects.toThrow(/returned no picture. It said: I can't draw that./);
  });
});

describe("image-generation helpers", () => {
  it("names files by the prompt's first words", () => {
    expect(imageSlug("Generate a picture of a cat smiling, please!")).toBe("generate-a-picture-of-a-cat");
    expect(imageSlug("🐱🐱")).toBe("image");
  });

  it("leaves an unknown shape out of the request", () => {
    expect(imageRequestBody({ model: "m", prompt: "p", aspectRatio: "5:7", reference: null })).not.toHaveProperty("image_config");
  });

  it("finds the picture in images or in content parts", () => {
    expect(pictureOf({ choices: [{ message: { content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "data:x" } }] } }] }))
      .toEqual({ url: "data:x", text: "hi" });
    expect(pictureOf({})).toEqual({ url: null, text: null });
  });

  it("decodes only picture data URLs", () => {
    expect(decodeDataUrl(`data:image/png;base64,${PNG.toString("base64")}`)?.bytes).toEqual(PNG);
    expect(decodeDataUrl("data:text/html;base64,PGI+")).toBeNull();
  });

  it("tells the model the chat already shows the picture", () => {
    const text = describeGenerated({ path: ".ucch/generated-images/t/cat-1.png", mediaType: "image/png", bytes: 2048, note: null });
    expect(text).toMatch(/saved it to \.ucch\/generated-images\/t\/cat-1\.png \(image\/png, 2 KB\)/);
    expect(text).toMatch(/do not embed it again/);
  });
});
