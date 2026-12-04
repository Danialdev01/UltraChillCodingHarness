import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, writeFile } from "@ucch/workspace-fs/fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { GENERATED_IMAGES_DIR, IMAGE_ASPECT_RATIOS } from "@ucch/protocol/plain";

/**
 * Pictures from a description, for every harness's `image_generate`.
 *
 * One OpenRouter chat completion asking for image output
 * (`modalities: ["image", "text"]`), the picture decoded from the data URL
 * it comes back as, and saved under `.ucch/generated-images/<turn>/` in the
 * session's checkout -- the folder Codex's own generation already uses, so
 * the chat's file route serves every harness's pictures the same way.
 *
 * Nothing here knows about turns or keys: the reactor resolves who pays and
 * which worktree, and this module only talks to the model and the disk.
 */

/** The largest picture kept. Image models return a few megabytes at most. */
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

/** The largest reference picture sent with an edit. */
const MAX_REFERENCE_BYTES = 10 * 1024 * 1024;

const IMAGE_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const REFERENCE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

export interface GenerateImageInput {
  apiKey: string;
  model: string;
  /** OpenRouter's API base, e.g. `https://openrouter.ai/api/v1`. */
  baseUrl: string;
  prompt: string;
  aspectRatio: string | null;
  /** A picture in the worktree to edit, relative to it. */
  referenceImage: string | null;
  /** The session's checkout: the picture is saved inside it. */
  worktree: string;
  /** Names the folder the picture lands in, so one turn's pictures stay together. */
  turnId: string;
  signal?: AbortSignal;
  onProgress?: (progress: number, stage: string) => void;
  /** Tests replace the network. */
  fetch?: typeof fetch;
}

export interface GeneratedImage {
  /** Relative to the worktree, `/`-separated. */
  path: string;
  mediaType: string;
  bytes: number;
  /** Whatever the model said beside the picture, if anything. */
  note: string | null;
}

/** A failure worded for the model and the person, not a stack. */
export class ImageGenerationError extends Error {}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/** A few words of the prompt, safe as a file name: "a-cat-smiling-in-the-sun". */
export function imageSlug(prompt: string): string {
  const words = prompt
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/)
    .filter(Boolean)
    .slice(0, 6);
  return words.join("-").slice(0, 48).replace(/-+$/, "") || "image";
}

/** The request body: one user message, image output, the shape where one was asked for. */
export function imageRequestBody(input: {
  model: string;
  prompt: string;
  aspectRatio: string | null;
  reference: { mediaType: string; data: string } | null;
}): Record<string, unknown> {
  const aspect = input.aspectRatio && (IMAGE_ASPECT_RATIOS as readonly string[]).includes(input.aspectRatio) ? input.aspectRatio : null;
  const text = input.reference
    ? `Edit the attached picture: ${input.prompt}`
    : `Generate a picture: ${input.prompt}`;
  return {
    model: input.model,
    messages: [
      {
        role: "user",
        content: input.reference
          ? [
              { type: "text", text },
              { type: "image_url", image_url: { url: `data:${input.reference.mediaType};base64,${input.reference.data}` } },
            ]
          : text,
      },
    ],
    modalities: ["image", "text"],
    // Models that take a shape read it here; the prompt says it too for those that do not.
    ...(aspect ? { image_config: { aspect_ratio: aspect } } : {}),
    stream: false,
  };
}

/** The first picture in a completion, as a URL (normally `data:`), and any text beside it. */
export function pictureOf(body: unknown): { url: string | null; text: string | null } {
  const message = (body as { choices?: { message?: Record<string, unknown> }[] } | null)?.choices?.[0]?.message;
  if (!message) return { url: null, text: null };
  const urlOf = (item: unknown): string | null => {
    if (!item || typeof item !== "object") return null;
    const value = item as { image_url?: { url?: unknown } | string; url?: unknown };
    const url = typeof value.image_url === "string" ? value.image_url : (value.image_url?.url ?? value.url);
    return typeof url === "string" && url ? url : null;
  };
  let url: string | null = null;
  for (const item of Array.isArray(message.images) ? message.images : []) {
    url ??= urlOf(item);
  }
  let text: string | null = typeof message.content === "string" ? message.content : null;
  if (Array.isArray(message.content)) {
    const parts: string[] = [];
    for (const part of message.content as unknown[]) {
      if (part && typeof part === "object" && (part as { type?: unknown }).type === "image_url") url ??= urlOf(part);
      else if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") parts.push((part as { text: string }).text);
    }
    text = parts.join("\n") || null;
  }
  return { url, text: text?.trim() || null };
}

/** A data URL's bytes, or null when it is not a picture this saves. */
export function decodeDataUrl(url: string): { mediaType: string; bytes: Buffer } | null {
  const match = /^data:(image\/[a-z+.-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(url);
  if (!match) return null;
  const mediaType = match[1]!.toLowerCase();
  if (!IMAGE_TYPES[mediaType]) return null;
  return { mediaType, bytes: Buffer.from(match[2]!, "base64") };
}

async function download(url: string, doFetch: typeof fetch, signal?: AbortSignal): Promise<{ mediaType: string; bytes: Buffer }> {
  const decoded = decodeDataUrl(url);
  if (decoded) return decoded;
  if (!/^https:\/\//i.test(url)) throw new ImageGenerationError("The image model returned a picture in a form this server cannot save.");
  const response = await doFetch(url, { ...(signal ? { signal } : {}), redirect: "error" });
  const mediaType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!response.ok || !IMAGE_TYPES[mediaType]) throw new ImageGenerationError(`The generated picture could not be downloaded (${response.status}).`);
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_IMAGE_BYTES) throw new ImageGenerationError("The generated picture is too large to save.");
  return { mediaType, bytes: Buffer.from(await response.arrayBuffer()) };
}

/** A workspace picture to send with an edit, confined to the worktree. */
async function readReference(worktree: string, path: string): Promise<{ mediaType: string; data: string }> {
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  const mediaType = REFERENCE_TYPES[extension];
  if (!mediaType) throw new ImageGenerationError(`${path}: reference_image must be a PNG, JPEG or WebP.`);
  const root = await realpath(worktree);
  let source: string;
  try {
    source = await realpath(resolve(root, path));
  } catch {
    throw new ImageGenerationError(`${path}: no such file in the workspace.`);
  }
  if (!within(root, source)) throw new ImageGenerationError(`${path}: reference_image must be inside the workspace.`);
  const bytes = await readFile(source);
  if (bytes.length > MAX_REFERENCE_BYTES) throw new ImageGenerationError(`${path}: reference_image is over 10 MB.`);
  return { mediaType, data: bytes.toString("base64") };
}

/**
 * Saves the picture under `.ucch/generated-images/<turn>/`, checking each
 * folder on the way: a symlink planted in the workspace must not carry the
 * write somewhere else. Named by the prompt and the bytes, so a second
 * picture never overwrites the first.
 */
async function save(worktree: string, turnId: string, prompt: string, picture: { mediaType: string; bytes: Buffer }): Promise<string> {
  const root = await realpath(worktree);
  let directory = root;
  for (const segment of [...GENERATED_IMAGES_DIR.split("/"), turnId]) {
    if (!/^[\w.-]+$/.test(segment) || segment === "." || segment === "..") throw new ImageGenerationError("Invalid image folder.");
    directory = join(directory, segment);
    await mkdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const info = await lstat(directory);
    if (!info.isDirectory() || !within(root, await realpath(directory))) {
      throw new ImageGenerationError("The image folder in this workspace is not a plain folder.");
    }
  }
  const hash = createHash("sha256").update(picture.bytes).digest("hex").slice(0, 8);
  const name = `${imageSlug(prompt)}-${hash}.${IMAGE_TYPES[picture.mediaType]}`;
  await writeFile(join(directory, name), picture.bytes, { flag: "wx", mode: 0o644 }).catch((error: NodeJS.ErrnoException) => {
    // The same bytes from the same prompt: already there, and identical.
    if (error.code !== "EEXIST") throw error;
  });
  return relative(root, join(directory, name)).split(sep).join("/");
}

/** Words for an OpenRouter refusal, by status. */
function refusal(status: number, body: string): string {
  let detail = body.slice(0, 300);
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === "string") detail = parsed.error.message.slice(0, 300);
  } catch {}
  if (status === 401) return "The OpenRouter key was refused. Check it in Settings → Keys.";
  if (status === 402) return "The OpenRouter key has no credit left for image generation.";
  if (status === 429) return "The image model is rate limited right now. Try again in a minute.";
  return `The image model failed (${status}): ${detail}`;
}

export async function generateImage(input: GenerateImageInput): Promise<GeneratedImage> {
  const doFetch = input.fetch ?? fetch;
  const progress = input.onProgress ?? (() => {});
  const reference = input.referenceImage ? await readReference(input.worktree, input.referenceImage) : null;

  // One request, answered whole: the model is drawing until it returns.
  progress(0.1, "Generating");
  const response = await doFetch(`${input.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    ...(input.signal ? { signal: input.signal } : {}),
    headers: {
      authorization: `Bearer ${input.apiKey}`,
      "content-type": "application/json",
      "x-title": "UCCH",
    },
    body: JSON.stringify(imageRequestBody({ model: input.model, prompt: input.prompt, aspectRatio: input.aspectRatio, reference })),
  });
  const raw = await response.text();
  if (!response.ok) throw new ImageGenerationError(refusal(response.status, raw));
  progress(0.85, "Receiving the picture");

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new ImageGenerationError("The image model sent an answer that is not JSON.");
  }
  const { url, text } = pictureOf(body);
  if (!url) {
    throw new ImageGenerationError(
      text
        ? `The image model returned no picture. It said: ${text.slice(0, 500)}`
        : `The image model returned no picture. Check that ${input.model} can output images.`,
    );
  }
  const picture = await download(url, doFetch, input.signal);
  if (picture.bytes.length === 0) throw new ImageGenerationError("The image model returned an empty picture.");
  if (picture.bytes.length > MAX_IMAGE_BYTES) throw new ImageGenerationError("The generated picture is too large to save.");

  progress(0.95, "Saving");
  const path = await save(input.worktree, input.turnId, input.prompt, picture);
  return { path, mediaType: picture.mediaType, bytes: picture.bytes.length, note: text };
}

/** What the model is told: where the picture is, and that the person can already see it. */
export function describeGenerated(image: GeneratedImage): string {
  const size = image.bytes >= 1024 * 1024 ? `${(image.bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(image.bytes / 1024))} KB`;
  return [
    `Generated the picture and saved it to ${image.path} (${image.mediaType}, ${size}).`,
    "The chat already shows it to the person under this call: do not embed it again. Say in a sentence what you made.",
    "To use it in the project, copy it to where it belongs.",
    ...(image.note ? [`The image model said: ${image.note.slice(0, 500)}`] : []),
  ].join("\n");
}
