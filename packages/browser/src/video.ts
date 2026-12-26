import { spawn } from "node:child_process";
import { access, constants, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { clock, parseCaptions, parseClockLines, transcriptText, type Cue } from "./captions.js";
import type { BrowserImage } from "./tools.js";
import { findFfmpeg } from "./recorder.js";
import { videoLink, type VideoLink, type VideoPlatform } from "./video-link.js";

/**
 * Videos a person links to or an agent recorded, as something a model can
 * use: details, a timed transcript, and contact sheets of frames.
 *
 * The platforms are read with yt-dlp, the one thing that keeps up with how
 * they change. It is only ever handed a link `videoLink` recognised, with its
 * extractors limited to those sites, so it cannot be pointed at the private
 * network; and it runs with a bare environment. Everything after the
 * download is ffmpeg on a local file.
 */

export class VideoError extends Error {}

export interface VideoOptions {
  /** yt-dlp's path; found in the usual places when absent. */
  ytdlp?: string | null;
  /** A Netscape cookies file, for videos a platform shows only when logged in. */
  cookiesFile?: string | null;
  /**
   * Speech to text for a clip of mono MP3, as `[m:ss] words` lines. Null when
   * whoever is asking has no key to pay for it with.
   */
  transcribe?: (who: { projectId: string; agentId: string }, mp3: Buffer, signal: AbortSignal) => Promise<string | null>;
}

export interface VideoInfo {
  platform: VideoPlatform | "file";
  id: string;
  url: string | null;
  title: string;
  author: string | null;
  published: string | null;
  /** Seconds; null until known (Instagram does not say). */
  duration: number | null;
  description: string;
  stats: string[];
  chapters: { at: number; title: string }[];
}

interface RawCaption {
  ext?: string;
  name?: string;
}
interface RawFormat {
  format_id?: string;
  width?: number;
  height?: number;
  rows?: number;
  columns?: number;
  fps?: number;
  fragments?: { url?: string; duration?: number }[];
}

/**
 * YouTube's timeline previews: sheets of small stills a couple of seconds
 * apart. They stand in when it refuses the video itself.
 */
export interface Storyboard {
  width: number;
  height: number;
  columns: number;
  rows: number;
  fps: number;
  sheets: { url: string; start: number }[];
}

export function storyboardOf(formats: readonly RawFormat[] | undefined): Storyboard | null {
  const best = (formats ?? [])
    .filter((f) => /^sb\d/.test(f.format_id ?? "") && (f.width ?? 0) >= 120 && f.fragments?.length)
    .sort((a, b) => b.width! - a.width!)[0];
  if (!best?.height || !best.rows || !best.columns || !best.fps) return null;
  let start = 0;
  const sheets = best.fragments!.map((f) => {
    const sheet = { url: f.url ?? "", start };
    start += f.duration ?? 0;
    return sheet;
  });
  if (sheets.some((s) => !/^https:\/\/i\.ytimg\.com\//.test(s.url))) return null;
  return { width: best.width!, height: best.height, columns: best.columns, rows: best.rows, fps: best.fps, sheets };
}

/** Which sheet holds the still for a moment, and where on it. */
export function stillAt(board: Storyboard, at: number): { sheet: number; x: number; y: number } {
  const next = board.sheets.findIndex((s) => s.start > at);
  const sheet = (next < 0 ? board.sheets.length : Math.max(1, next)) - 1;
  const cell = Math.min(board.rows * board.columns - 1, Math.floor((at - board.sheets[sheet]!.start) * board.fps + 1e-6));
  return { sheet, x: (cell % board.columns) * board.width, y: Math.floor(cell / board.columns) * board.height };
}

interface RawInfo {
  _type?: string;
  entries?: (RawInfo | null)[];
  id?: string;
  title?: string;
  uploader?: string;
  channel?: string;
  upload_date?: string;
  duration?: number;
  description?: string;
  language?: string | null;
  is_live?: boolean;
  live_status?: string;
  view_count?: number;
  like_count?: number;
  comment_count?: number;
  webpage_url?: string;
  formats?: RawFormat[];
  chapters?: { start_time?: number; title?: string }[] | null;
  subtitles?: Record<string, RawCaption[]>;
  automatic_captions?: Record<string, RawCaption[]>;
}

const YTDLP_CANDIDATES = ["/opt/yt-dlp/bin/yt-dlp", "/usr/local/bin/yt-dlp", "/usr/bin/yt-dlp", "/opt/homebrew/bin/yt-dlp"];
/** With `web_safari`, YouTube lists its streams (HLS), which it refuses to a server less often than its files. */
const YOUTUBE_CLIENTS = "youtube:player_client=default,web_safari";
/** Downloads at once across the server. */
const MAX_DOWNLOADS = 2;
/** The longest video whose picture is downloaded; a longer one still gives its transcript. */
export const MAX_FRAMES_DURATION_S = 2 * 3600;
/** The most speech sent to a model for one video: it is billed to the person's key. */
export const MAX_SPEECH_S = 30 * 60;
const SPEECH_CHUNK_S = 600;
const FRAMES_PER_SHEET = 12;

export async function findYtdlp(configured?: string | null): Promise<string | null> {
  for (const path of configured ? [configured] : YTDLP_CANDIDATES) {
    if (await access(path, constants.X_OK).then(() => true, () => false)) return path;
  }
  return null;
}

/** Which caption track to fetch: one a person wrote before a generated one, and never a machine translation. */
export function pickCaptions(info: Pick<RawInfo, "language" | "subtitles" | "automatic_captions">): { lang: string; auto: boolean } | null {
  const best = (langs: string[]) => {
    const spoken = info.language?.split("-")[0];
    return (spoken && (langs.find((l) => l === info.language) ?? langs.find((l) => l.split("-")[0] === spoken))) || null;
  };
  const written = Object.keys(info.subtitles ?? {}).filter((l) => l !== "live_chat");
  const pick = best(written) ?? written.find((l) => /^en\b/.test(l)) ?? written[0];
  if (pick) return { lang: pick, auto: false };
  // YouTube lists every language it could translate to; `-orig` marks the real one.
  const auto = Object.keys(info.automatic_captions ?? {});
  const heard = auto.find((l) => l.endsWith("-orig")) ?? best(auto) ?? (auto.length <= 3 ? auto[0] : undefined);
  return heard ? { lang: heard, auto: true } : null;
}

export class VideoReader {
  #downloads = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(private readonly options: VideoOptions = {}) {}

  /** What the platform says about a video and its captions, without downloading the picture. */
  async describe(link: VideoLink, signal: AbortSignal): Promise<{ info: VideoInfo; transcript: string | null }> {
    return this.#scratch(async (dir) => {
      const { raw, file } = await this.#lookup(link, dir, signal);
      const cues = await this.#captions(raw, file, dir, signal);
      return { info: infoOf(link, raw), transcript: cues ? transcriptText(cues) : null };
    });
  }

  /**
   * A linked video kept in `folder` for the session: its file (when the
   * picture is wanted), details and transcript, reused by later calls.
   */
  async fetch(
    link: VideoLink,
    folder: string,
    want: { picture: boolean; transcript: boolean },
    who: { projectId: string; agentId: string },
    signal: AbortSignal,
  ): Promise<{ info: VideoInfo; file: string | null; storyboard: Storyboard | null; transcript: string | null; notes: string[] }> {
    return this.#scratch(async (dir) => {
      const notes: string[] = [];
      const { raw, file: infoFile } = await this.#lookup(link, dir, signal);
      const info = infoOf(link, raw);
      const base = join(folder, `${link.platform}-${info.id}`);
      const video = `${base}.mp4`;
      const text = `${base}.txt`;
      const has = (path: string) => stat(path).then((s) => s.size > 0, () => false);

      let transcript = want.transcript && (await has(text)) ? await readFile(text, "utf8") : null;
      const cues = want.transcript && !transcript ? await this.#captions(raw, infoFile, dir, signal) : null;
      if (cues) transcript = transcriptText(cues);
      const hear = want.transcript && !transcript && Boolean(this.options.transcribe);

      const tooLong = (info.duration ?? 0) > MAX_FRAMES_DURATION_S;
      if (tooLong && want.picture) notes.push("The video is over two hours long, so it was not downloaded.");
      let file: string | null = null;
      if (!tooLong && (want.picture || hear)) {
        try {
          if (!(await has(video))) await this.#download(link, info, infoFile, dir, video, signal);
          file = video;
          info.duration ??= await durationOf(video, signal);
        } catch (error) {
          // The details and the transcript are still worth having.
          if (signal.aborted || !(error instanceof VideoError)) throw error;
          notes.push(`The video itself could not be downloaded: ${error.message}`);
        }
      }
      const storyboard = want.picture && !file ? storyboardOf(raw.formats) : null;
      if (storyboard) notes.push(`The frames are ${link.platform === "youtube" ? "YouTube's" : "the platform's"} own small preview stills (${storyboard.width}x${storyboard.height}), so fine text in them may not be readable.`);
      if (hear && file) transcript = await this.#listen(file, info.duration, dir, who, notes, signal);
      if (want.transcript && !transcript && !notes.some((n) => n.startsWith("Speech"))) {
        notes.push(
          "The platform has no captions for this video, and its speech was not transcribed.",
        );
      }
      if (transcript) await writeFile(text, transcript);
      return { info, file, storyboard, transcript, notes };
    });
  }

  /** A video file already on disk: its length, and its speech when asked for. */
  async file(
    path: string,
    wantTranscript: boolean,
    who: { projectId: string; agentId: string },
    signal: AbortSignal,
  ): Promise<{ info: VideoInfo; file: string; transcript: string | null; notes: string[] }> {
    return this.#scratch(async (dir) => {
      const notes: string[] = [];
      const duration = await durationOf(path, signal);
      if (duration === null) throw new VideoError(`${basename(path)} is not a video ffmpeg can read.`);
      const transcript = wantTranscript && this.options.transcribe ? await this.#listen(path, duration, dir, who, notes, signal) : null;
      const info: VideoInfo = {
        platform: "file", id: basename(path, extname(path)), url: null, title: basename(path), author: null, published: null,
        duration, description: "", stats: [], chapters: [],
      };
      return { info, file: path, transcript, notes };
    });
  }

  // ---- yt-dlp ---------------------------------------------------------------

  async #lookup(link: VideoLink, dir: string, signal: AbortSignal): Promise<{ raw: RawInfo; file: string }> {
    const out = await this.#ytdlp(link.platform, dir, ["--dump-single-json", "--skip-download", "--", link.url], 60_000, signal);
    let raw = JSON.parse(out) as RawInfo;
    // An Instagram carousel is a playlist: the first video in it is the one meant.
    if (raw._type === "playlist") {
      const first = raw.entries?.find((e) => e?.formats?.length);
      if (!first) throw new VideoError("There is no video at that link.");
      raw = { ...first, description: first.description ?? raw.description, uploader: first.uploader ?? raw.uploader };
    }
    if (raw.is_live || raw.live_status === "is_upcoming") throw new VideoError("That is a live or upcoming stream; it can be read once it has ended.");
    const file = join(dir, "info.json");
    await writeFile(file, JSON.stringify(raw));
    return { raw, file };
  }

  async #captions(raw: RawInfo, infoFile: string, dir: string, signal: AbortSignal): Promise<Cue[] | null> {
    const pick = pickCaptions(raw);
    if (!pick) return null;
    const folder = join(dir, "captions");
    await mkdir(folder, { recursive: true });
    try {
      await this.#ytdlp(
        null,
        dir,
        ["--load-info-json", infoFile, "--skip-download", pick.auto ? "--write-auto-subs" : "--write-subs",
          "--sub-langs", pick.lang.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "--sub-format", "json3/vtt/srt", "-o", join(folder, "c.%(ext)s")],
        45_000,
        signal,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      return null; // Captions are a bonus; the speech can still be heard.
    }
    const [name] = await readdir(folder);
    const cues = name ? parseCaptions(await readFile(join(folder, name), "utf8")) : [];
    return cues.length ? cues : null;
  }

  async #download(link: VideoLink, info: VideoInfo, infoFile: string, dir: string, to: string, signal: AbortSignal): Promise<void> {
    while (this.#downloads >= MAX_DOWNLOADS) await new Promise<void>((next) => this.#waiting.push(next));
    this.#downloads++;
    try {
      signal.throwIfAborted();
      const ffmpeg = await requireFfmpeg();
      const args = (source: string[]) => [
        // `res` is the shorter side, so a portrait video is judged as a landscape one is.
        "-f", `${link.platform === "youtube" ? "bv*[protocol^=m3u8]+ba[protocol^=m3u8]/b[protocol^=m3u8]/" : ""}bv*+ba/b`,
        "-N", "8", "--fragment-retries", "1", "--abort-on-unavailable-fragments", "-S", `res:${(info.duration ?? 0) > 1200 ? 480 : 720},vcodec:h264,ext:mp4`,
        "--max-filesize", "500M", "--merge-output-format", "mp4", "--remux-video", "mp4", "--ffmpeg-location", ffmpeg,
        "-o", join(dir, "video.%(ext)s"), ...source,
      ];
      await this.#ytdlp(link.platform, dir, args(["--load-info-json", infoFile]), link.platform === "youtube" ? 80_000 : 150_000, signal);
      const made = (await readdir(dir)).find((n) => n === "video.mp4");
      if (!made) throw new VideoError("The video is larger than 500 MB, so it was not downloaded.");
      await rename(join(dir, made), to).catch(async () => copyFile(join(dir, made), to));
    } finally {
      this.#downloads--;
      this.#waiting.shift()?.();
    }
  }

  async #ytdlp(platform: VideoPlatform | null, dir: string, args: string[], timeoutMs: number, signal: AbortSignal): Promise<string> {
    const bin = await findYtdlp(this.options.ytdlp);
    if (!bin) throw new VideoError("Video links need yt-dlp, which is not installed on this server.");
    const common = [
      "--ignore-config", "--no-playlist", "--no-warnings", "--no-progress", "--socket-timeout", "15", "--retries", "2",
      "--use-extractors", "youtube,youtubeytbe,tiktok,vm.tiktok,instagram,facebook,facebook:reel,facebookredirecturl",
      "--js-runtimes", `node:${process.execPath}`, "--extractor-args", YOUTUBE_CLIENTS,
    ];
    if (this.options.cookiesFile && platform) {
      // yt-dlp writes cookies back; the server's own file stays as it was given.
      const jar = join(dir, "cookies.txt");
      await copyFile(this.options.cookiesFile, jar).then(() => common.push("--cookies", jar), () => {});
    }
    const result = await run(bin, [...common, ...args], { timeoutMs, signal, cwd: dir, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, LANG: "C.UTF-8" } });
    if (result.code !== 0) throw new VideoError(friendly(result.stderr, result.timedOut));
    return result.stdout;
  }

  // ---- speech ---------------------------------------------------------------

  async #listen(file: string, duration: number | null, dir: string, who: { projectId: string; agentId: string }, notes: string[], signal: AbortSignal): Promise<string | null> {
    const ffmpeg = await requireFfmpeg();
    const end = Math.min(duration ?? MAX_SPEECH_S, MAX_SPEECH_S);
    const cues: Cue[] = [];
    for (let at = 0; at < end; at += SPEECH_CHUNK_S) {
      const mp3 = join(dir, `speech-${at}.mp3`);
      const made = await run(
        ffmpeg,
        ["-v", "error", "-nostdin", "-y", "-ss", String(at), "-t", String(Math.min(SPEECH_CHUNK_S, end - at)), "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k", mp3],
        { timeoutMs: 60_000, signal },
      );
      const audio = made.code === 0 ? await readFile(mp3).catch(() => null) : null;
      if (!audio?.length) {
        if (at === 0) notes.push("Speech: the video has no sound.");
        break;
      }
      let text: string | null;
      try {
        text = await this.options.transcribe!(who, audio, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        notes.push(`Speech could not be transcribed: ${error instanceof Error ? error.message : String(error)}`);
        break;
      }
      if (text === null) {
        notes.push("Speech was not transcribed: that needs an OpenRouter key in Settings → AI Provider.");
        break;
      }
      cues.push(...parseClockLines(text, at));
    }
    if ((duration ?? 0) > MAX_SPEECH_S && cues.length) notes.push(`Speech after ${clock(MAX_SPEECH_S)} was not transcribed.`);
    if (!cues.length && !notes.some((n) => n.startsWith("Speech"))) notes.push("Speech: none was heard.");
    return cues.length ? transcriptText(cues) : null;
  }

  async #scratch<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "ucch-video-"));
    try {
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

function infoOf(link: VideoLink, raw: RawInfo): VideoInfo {
  const count = (n: number | undefined, what: string) => (typeof n === "number" ? [`${n.toLocaleString("en-US")} ${what}`] : []);
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(raw.upload_date ?? "");
  return {
    platform: link.platform,
    id: (raw.id ?? "video").replace(/[^\w-]/g, "_").slice(0, 60),
    url: raw.webpage_url ?? link.url,
    title: raw.title ?? "Untitled video",
    author: raw.channel ?? raw.uploader ?? null,
    published: date ? `${date[1]}-${date[2]}-${date[3]}` : null,
    duration: raw.duration ?? null,
    description: (raw.description ?? "").trim(),
    stats: [...count(raw.view_count, "views"), ...count(raw.like_count, "likes"), ...count(raw.comment_count, "comments")],
    chapters: (raw.chapters ?? []).map((c) => ({ at: c.start_time ?? 0, title: c.title ?? "" })),
  };
}

/** yt-dlp's last error in words that say what to do about it. */
export function friendly(stderr: string, timedOut = false): string {
  if (timedOut) return "The platform took too long to answer; try again shortly.";
  if (/HTTP Error 403|downloaded file is empty/i.test(stderr)) return "the platform refused it to this server. The person can attach the file instead, or an administrator can set VIDEO_COOKIES_FILE.";
  const line = stderr.split("\n").filter((l) => l.startsWith("ERROR")).at(-1)?.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, "") ?? "yt-dlp failed";
  if (/not a bot|log ?in|sign in|cookies|registered users|rate.?limit|empty media response/i.test(line)) {
    return "The platform will not show this video without a login, or is limiting this server. An administrator can set VIDEO_COOKIES_FILE; otherwise ask the person to attach the video file.";
  }
  if (/no video|unsupported url|there('s| is) no/i.test(line)) return "There is no video at that link.";
  if (/private|unavailable|removed|deleted|not available/i.test(line)) return `The video cannot be opened: ${line.slice(0, 200)}`;
  return `The video could not be read: ${line.slice(0, 300)}`;
}

/** The details as Markdown, for a model or a staged attachment. */
export function describeVideo(info: VideoInfo): string {
  const facts = [
    info.url && `- Link: ${info.url}`,
    info.author && `- By: ${info.author}`,
    info.published && `- Published: ${info.published}`,
    info.duration !== null && `- Length: ${clock(info.duration)}`,
    info.stats.length > 0 && `- ${info.stats.join(", ")}`,
  ].filter(Boolean);
  return [
    `# ${info.title}`,
    facts.join("\n"),
    info.description && `## Description\n\n${info.description.slice(0, 3000)}`,
    info.chapters.length > 0 && `## Chapters\n\n${info.chapters.slice(0, 60).map((c) => `[${clock(c.at)}] ${c.title}`).join("\n")}`,
  ].filter(Boolean).join("\n\n");
}

// ---- frames ------------------------------------------------------------------

async function requireFfmpeg(): Promise<string> {
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) throw new VideoError("Reading a video needs ffmpeg, which is not installed on this server.");
  return ffmpeg;
}

/** A file's length and shape, from what ffmpeg prints about it; null when it is not a video. */
async function probe(path: string, signal: AbortSignal): Promise<{ duration: number | null; portrait: boolean } | null> {
  const ffmpeg = await requireFfmpeg();
  const { stderr } = await run(ffmpeg, ["-hide_banner", "-nostdin", "-i", path], { timeoutMs: 20_000, signal });
  const size = /Video:.*?\b(\d{2,5})x(\d{2,5})\b/.exec(stderr);
  if (!size) return null;
  const time = /Duration: (\d+):(\d+):([\d.]+)/.exec(stderr);
  const turned = /rotation of -?90/.test(stderr);
  return {
    duration: time ? Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) : null,
    portrait: Number(size[2]) > Number(size[1]) !== turned,
  };
}

async function durationOf(path: string, signal: AbortSignal): Promise<number | null> {
  return (await probe(path, signal))?.duration ?? null;
}

/** `count` frames spread over a span, as JPEG contact sheets with each frame's time on it. */
export async function contactSheets(
  video: string | Storyboard,
  span: { start: number; end: number; count: number },
  out: (n: number) => { full: string; rel: string },
  signal: AbortSignal,
): Promise<{ images: BrowserImage[]; times: number[] }> {
  const ffmpeg = await requireFfmpeg();
  const board = typeof video === "string" ? null : video;
  const shape = typeof video === "string" ? await probe(video, signal) : { portrait: video.height > video.width };
  if (!shape) throw new VideoError("ffmpeg found no picture in that video.");
  const length = "duration" in shape ? shape.duration : null;
  // A recording can come out a little shorter than the time it ran for.
  const end = length && span.start < length ? Math.min(span.end, length) : span.end;
  const width = shape.portrait ? 320 : 480;
  const cols = shape.portrait ? 4 : 3;
  const dir = await mkdtemp(join(tmpdir(), "ucch-frames-"));
  try {
    const saved = new Map<number, Promise<string>>();
    /** ffmpeg's input for one moment, and what to cut out of it. */
    const source = async (at: number): Promise<{ input: string[]; crop: string }> => {
      if (!board) return { input: ["-ss", at.toFixed(3), "-i", video as string], crop: "" };
      const still = stillAt(board, at);
      if (!saved.has(still.sheet)) {
        saved.set(still.sheet, (async () => {
          const response = await fetch(board.sheets[still.sheet]!.url, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), redirect: "error" });
          if (!response.ok) throw new VideoError("The preview stills could not be fetched.");
          const path = join(dir, `board-${still.sheet}.img`);
          await writeFile(path, Buffer.from(await response.arrayBuffer()));
          return path;
        })());
      }
      return { input: ["-i", await saved.get(still.sheet)!], crop: `crop=${board.width}:${board.height}:${still.x}:${still.y},` };
    };
    const wanted = Array.from({ length: span.count }, (_, i) => span.start + ((i + 0.5) * (end - span.start)) / span.count);
    const shot = async (at: number, i: number, label: boolean): Promise<boolean> => {
      const time = `${clock(at)}${end - span.start < span.count * 2 ? `.${Math.floor((at % 1) * 10)}` : ""}`.replace(/:/g, "\\:");
      const file = join(dir, `${String(i).padStart(3, "0")}.jpg`);
      const text = label ? `,drawtext=text='${time}':x=8:y=8:fontsize=22:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=5` : "";
      const from = await source(at);
      const made = await run(
        ffmpeg,
        ["-v", "error", "-nostdin", "-y", "-threads", "1", ...from.input, "-frames:v", "1", "-vf", `${from.crop}scale=${width}:-2${text}`, "-q:v", "3", file],
        { timeoutMs: 30_000, signal },
      );
      if (made.code === 0 && (await stat(file).then((s) => s.size > 0, () => false))) return true;
      // An ffmpeg without a font still gives the picture.
      return label ? shot(at, i, false) : false;
    };
    const taken: { at: number; i: number }[] = [];
    // Two at a time: fast enough, and it leaves the server its cores.
    for (let i = 0; i < wanted.length; i += 2) {
      const pair = wanted.slice(i, i + 2).map((at, k) => ({ at, i: i + k }));
      const ok = await Promise.all(pair.map((p) => shot(p.at, p.i, true)));
      taken.push(...pair.filter((_, k) => ok[k]));
    }
    if (!taken.length) throw new VideoError("No frame could be read from that part of the video.");
    const images: BrowserImage[] = [];
    for (let n = 0; n * FRAMES_PER_SHEET < taken.length; n++) {
      const part = taken.slice(n * FRAMES_PER_SHEET, (n + 1) * FRAMES_PER_SHEET);
      const folder = join(dir, `sheet-${n}`);
      await mkdir(folder);
      for (const [k, frame] of part.entries()) await rename(join(dir, `${String(frame.i).padStart(3, "0")}.jpg`), join(folder, `${String(k).padStart(3, "0")}.jpg`));
      const file = out(n + 1);
      const across = Math.min(cols, part.length);
      const made = await run(
        ffmpeg,
        ["-v", "error", "-nostdin", "-y", "-framerate", "1", "-i", join(folder, "%03d.jpg"), "-frames:v", "1", "-vf", `tile=${across}x${Math.ceil(part.length / across)}:padding=6:color=0x202020`, "-q:v", "4", file.full],
        { timeoutMs: 30_000, signal },
      );
      if (made.code !== 0) throw new VideoError("The frames could not be put on a sheet.");
      images.push({ mediaType: "image/jpeg", data: (await readFile(file.full)).toString("base64"), path: file.rel });
    }
    return { images, times: taken.map((t) => t.at) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function run(
  bin: string,
  args: string[],
  options: { timeoutMs: number; signal: AbortSignal; cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    options.signal.throwIfAborted();
    // Its own process group: yt-dlp starts ffmpeg and node, which must stop with it.
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], detached: true, ...(options.cwd ? { cwd: options.cwd } : {}), ...(options.env ? { env: options.env } : {}) });
    const stdout: Buffer[] = [];
    let stderr = "";
    let timedOut = false;
    const kill = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    options.signal.addEventListener("abort", kill, { once: true });
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-20_000)));
    const done = () => {
      clearTimeout(timer);
      options.signal.removeEventListener("abort", kill);
    };
    child.on("error", (error) => (done(), reject(error)));
    child.on("close", (code) => {
      done();
      if (options.signal.aborted) return reject(new VideoError("The video call was cancelled."));
      resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr, timedOut });
    });
  });
}

export { videoLink };
