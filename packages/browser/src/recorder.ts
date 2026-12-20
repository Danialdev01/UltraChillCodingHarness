import { spawn, type ChildProcess } from "node:child_process";
import { access, constants, stat } from "node:fs/promises";
import type { BrowserFrame } from "./manager.js";

/**
 * Screen recordings of a tab (`browser_record`), from the same CDP
 * screencast the Browser view watches: no second capture path, and no
 * Playwright video (that needs a context made for it, and the browser
 * download this package does without).
 *
 * The screencast sends a frame only when the page changes, so frames are
 * not a clock: the latest one is written to ffmpeg at a fixed rate, which
 * keeps a still page still for as long as it really was, and the length of
 * the video the length of the recording.
 */

const FFMPEG_CANDIDATES = ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/opt/homebrew/bin/ffmpeg"];

/** Frames per second written: smooth enough to follow a scroll, cheap to encode. */
export const RECORD_FPS = 12;
/** The widest a recording is encoded at; a narrower viewport keeps its own size. */
const MAX_WIDTH = 1280;
/** Recordings encoding at once across the server: each holds an ffmpeg. */
export const MAX_RECORDINGS = 4;

export async function findFfmpeg(configured = process.env.BROWSER_FFMPEG): Promise<string | null> {
  for (const path of configured ? [configured] : FFMPEG_CANDIDATES) {
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {
      // Not this one.
    }
  }
  return null;
}

/** Even, as yuv420p needs, and no wider than `MAX_WIDTH`. */
export function outputSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, MAX_WIDTH / Math.max(1, width));
  const even = (n: number) => Math.max(2, Math.round((n * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}

/** ffmpeg's arguments: MJPEG frames on stdin at `RECORD_FPS`, VP9 WebM out, letterboxed to the starting viewport. */
export function ffmpegArgs(size: { width: number; height: number }, out: string): string[] {
  const { width: w, height: h } = size;
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "image2pipe",
    "-framerate",
    String(RECORD_FPS),
    "-c:v",
    "mjpeg",
    "-i",
    "-",
    // A viewport change mid-recording: fitted into the first size, not a broken stream.
    "-vf",
    `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`,
    "-c:v",
    "libvpx-vp9",
    "-deadline",
    "realtime",
    "-cpu-used",
    "8",
    "-row-mt",
    "1",
    "-b:v",
    "0",
    "-crf",
    "38",
    "-an",
    out,
  ];
}

export interface RecordingResult {
  rel: string;
  seconds: number;
  bytes: number;
  /** Why it stopped before being asked to, if it did. */
  stoppedBy: "request" | "limit" | "tab closed";
  error: string | null;
}

export class Recording {
  readonly startedAt = Date.now();
  #latest: Buffer | null = null;
  #ffmpeg: ChildProcess | null = null;
  #ticker: NodeJS.Timeout | null = null;
  #limit: NodeJS.Timeout;
  #written = 0;
  #blocked = false;
  #stderr = "";
  #result: Promise<RecordingResult> | null = null;
  #exited: Promise<number | null> | null = null;
  #unwatch: (() => void) | null = null;

  constructor(
    readonly file: { full: string; rel: string },
    private readonly ffmpeg: string,
    maxSeconds: number,
    private readonly onDone: () => void,
    private readonly viewport: { width: number; height: number } | null,
    private readonly spawnFfmpeg: typeof spawn = spawn,
  ) {
    this.#limit = setTimeout(() => void this.stop("limit"), maxSeconds * 1000);
    this.#limit.unref?.();
  }

  /** The screencast's unsubscribe, once it is subscribed. */
  attach(unwatch: () => void): void {
    if (this.#result) unwatch();
    else this.#unwatch = unwatch;
  }

  get stopped(): boolean {
    return this.#result !== null;
  }

  frame(frame: BrowserFrame): void {
    if (this.#result) return;
    this.#latest = Buffer.from(frame.data, "base64");
    if (!this.#ffmpeg) {
      // The tab may already have resized before Chromium delivers its first frame.
      const { width, height } = this.viewport ?? frame;
      this.#start(outputSize(width, height));
    }
  }

  #start(size: { width: number; height: number }): void {
    const child = this.spawnFfmpeg(this.ffmpeg, ffmpegArgs(size, this.file.full), { stdio: ["pipe", "ignore", "pipe"] });
    this.#ffmpeg = child;
    this.#exited = new Promise((resolve) => {
      child.once("close", (code) => resolve(code));
      child.once("error", (error) => {
        this.#stderr += error.message;
        resolve(null);
      });
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (this.#stderr.length < 2000) this.#stderr += chunk.toString();
    });
    child.stdin?.on("error", () => {});
    child.stdin?.on("drain", () => (this.#blocked = false));
    this.#ticker = setInterval(() => this.#tick(), 1000 / RECORD_FPS);
    this.#tick();
  }

  #tick(): void {
    const stdin = this.#ffmpeg?.stdin;
    if (!stdin || !this.#latest || this.#blocked || stdin.destroyed) return;
    this.#written++;
    // A slow encoder drops frames rather than buffering the whole recording.
    if (!stdin.write(this.#latest)) this.#blocked = true;
  }

  /** Ends the recording and waits for the file; the same answer however often it is asked. */
  stop(reason: RecordingResult["stoppedBy"] = "request"): Promise<RecordingResult> {
    this.#result ??= this.#finish(reason);
    return this.#result;
  }

  async #finish(reason: RecordingResult["stoppedBy"]): Promise<RecordingResult> {
    clearTimeout(this.#limit);
    if (this.#ticker) clearInterval(this.#ticker);
    this.#unwatch?.();
    this.#unwatch = null;
    const seconds = Math.round((Date.now() - this.startedAt) / 100) / 10;
    let error: string | null = null;
    if (!this.#ffmpeg) error = "No frame arrived from the tab, so nothing was recorded.";
    else {
      this.#ffmpeg.stdin?.end();
      const code = await Promise.race([this.#exited, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 30_000).unref?.())]);
      if (code === "timeout") {
        this.#ffmpeg.kill("SIGKILL");
        error = "ffmpeg did not finish encoding in time.";
      } else if (code !== 0) error = `ffmpeg failed${this.#stderr ? `: ${this.#stderr.trim().split("\n").at(-1)}` : ""}.`;
      else if (this.#written === 0) error = "No frame was written.";
    }
    const bytes = error ? 0 : await stat(this.file.full).then((s) => s.size, () => 0);
    this.onDone();
    return { rel: this.file.rel, seconds, bytes, stoppedBy: reason, error };
  }
}
