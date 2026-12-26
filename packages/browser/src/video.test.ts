import { execFile } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseCaptions, parseClockLines, transcriptText } from "./captions.js";
import { findFfmpeg } from "./recorder.js";
import { contactSheets, friendly, pickCaptions, stillAt, storyboardOf, videoLink, VideoReader } from "./video.js";

describe("videoLink", () => {
  it.each([
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10", "youtube"],
    ["https://youtu.be/dQw4w9WgXcQ?si=x", "youtube"],
    ["https://m.youtube.com/shorts/tPEE9ZwTmy0", "youtube"],
    ["https://www.tiktok.com/@scout2015/video/6718335390845095173", "tiktok"],
    ["https://vm.tiktok.com/ZMabc123/", "tiktok"],
    ["https://www.instagram.com/reel/Chunk8-jurw/", "instagram"],
    ["https://www.instagram.com/someone/reel/Chunk8-jurw/", "instagram"],
    ["https://www.facebook.com/watch/?v=647537299265662", "facebook"],
    ["https://www.facebook.com/page/videos/10153231379946729/", "facebook"],
    ["https://www.facebook.com/share/v/1AbCdEf/", "facebook"],
    ["https://fb.watch/abc123/", "facebook"],
  ])("knows %s", (url, platform) => expect(videoLink(url)?.platform).toBe(platform));

  // yt-dlp is only ever handed what this accepts, so a look-alike must not pass.
  it.each([
    "https://www.youtube.com/@channel",
    "https://www.instagram.com/someone/",
    "https://www.facebook.com/somepage",
    "https://youtube.com.evil.test/watch?v=x",
    "https://evil.test/?u=https://youtu.be/x",
    "http://user:pw@youtu.be/x",
    "https://youtu.be:8443/x",
    "file:///etc/passwd",
    "http://169.254.169.254/watch?v=x",
    "--exec=id",
  ])("refuses %s", (url) => expect(videoLink(url)).toBeNull());
});

describe("captions", () => {
  it("reads json3, WebVTT and SubRip, once per repeated line", () => {
    expect(parseCaptions(JSON.stringify({ events: [{ tStartMs: 1500, segs: [{ utf8: "Hello " }, { utf8: "there" }] }, { tStartMs: 2000 }] }))).toEqual([{ at: 1.5, text: "Hello there" }]);
    expect(parseCaptions("WEBVTT\n\n00:01.000 --> 00:02.000 align:start\n<c>One</c> &amp; two\n\n00:02.000 --> 00:03.000\nOne & two\nThree")).toEqual([
      { at: 1, text: "One & two" },
      { at: 2, text: "Three" },
    ]);
    expect(parseCaptions("1\r\n01:00:02,500 --> 01:00:03,000\r\nLate\r\n")).toEqual([{ at: 3602.5, text: "Late" }]);
  });

  it("joins short cues under one time and reads a speech model's lines back", () => {
    expect(transcriptText([{ at: 0, text: "a" }, { at: 5, text: "b" }, { at: 30, text: "c" }])).toBe("[0:00] a b\n[0:30] c");
    expect(parseClockLines("[0:05] Hi\nagain\n[1:00] Bye", 600)).toEqual([{ at: 605, text: "Hi again" }, { at: 660, text: "Bye" }]);
  });

  it("takes the spoken language, never a translation", () => {
    const track = [{ ext: "json3" }];
    expect(pickCaptions({ subtitles: { de: track, en: track, live_chat: track } })).toEqual({ lang: "en", auto: false });
    expect(pickCaptions({ automatic_captions: { af: track, en: track, fr: track, "ms-orig": track } })).toEqual({ lang: "ms-orig", auto: true });
    expect(pickCaptions({ automatic_captions: { af: track, en: track, fr: track, zu: track } })).toBeNull();
    expect(pickCaptions({ automatic_captions: { vi_VN: track } })).toEqual({ lang: "vi_VN", auto: true });
  });
});

describe("storyboard", () => {
  const formats = [
    { format_id: "sb1", width: 48, height: 27, rows: 10, columns: 10, fps: 1, fragments: [{ url: "https://i.ytimg.com/a", duration: 10 }] },
    { format_id: "sb0", width: 320, height: 180, rows: 3, columns: 3, fps: 0.5, fragments: [{ url: "https://i.ytimg.com/a", duration: 18 }, { url: "https://i.ytimg.com/b", duration: 4 }] },
  ];
  it("finds the still for a moment on the sharpest sheet", () => {
    const board = storyboardOf(formats)!;
    expect(board.width).toBe(320);
    expect(stillAt(board, 0)).toEqual({ sheet: 0, x: 0, y: 0 });
    expect(stillAt(board, 8)).toEqual({ sheet: 0, x: 320, y: 180 });
    expect(stillAt(board, 20)).toEqual({ sheet: 1, x: 320, y: 0 });
  });
  it("fetches nothing from another host", () => {
    expect(storyboardOf([{ ...formats[1]!, fragments: [{ url: "http://10.0.0.1/a", duration: 1 }] }])).toBeNull();
  });
});

it("says what to do about a login wall", () => {
  expect(friendly("ERROR: [youtube] x: Sign in to confirm you’re not a bot.")).toMatch(/VIDEO_COOKIES_FILE/);
  expect(friendly("", true)).toMatch(/too long/);
});

const ffmpeg = await findFfmpeg();
describe.skipIf(!ffmpeg)("with ffmpeg", () => {
  let dir: string;
  let clip: string;
  const who = { projectId: "p", agentId: "a" };
  const signal = new AbortController().signal;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "ucch-video-test-"));
    clip = join(dir, "clip.mp4");
    await promisify(execFile)(ffmpeg!, ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=10:duration=4", "-f", "lavfi", "-i", "sine=duration=4", "-pix_fmt", "yuv420p", clip]);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it("puts frames on sheets, twelve to each, within the clip's real length", async () => {
    const { images, times } = await contactSheets(clip, { start: 0, end: 5, count: 14 }, (n) => ({ full: join(dir, `s${n}.jpg`), rel: `s${n}.jpg` }), signal);
    expect(images.map((i) => i.path)).toEqual(["s1.jpg", "s2.jpg"]);
    expect(times).toHaveLength(14);
    expect(Math.max(...times)).toBeLessThan(4);
    expect(Buffer.from(images[0]!.data, "base64").subarray(0, 2).toString("hex")).toBe("ffd8");
  });

  it("hears a file's speech, and says when nobody can pay for that", async () => {
    const heard = await new VideoReader({ transcribe: async () => "[0:01] Hello" }).file(clip, true, who, signal);
    expect(heard.transcript).toBe("[0:01] Hello");
    expect(heard.info.duration).toBeCloseTo(4, 0);
    const poor = await new VideoReader({ transcribe: async () => null }).file(clip, true, who, signal);
    expect(poor.notes.join()).toMatch(/OpenRouter key/);
    await writeFile(join(dir, "not.mp4"), "text");
    await expect(new VideoReader().file(join(dir, "not.mp4"), false, who, signal)).rejects.toThrow(/not a video/);
  });

  // A stand-in for yt-dlp: details and captions answer, the download is refused.
  it("keeps the details and transcript when the platform refuses the video, and leaks no environment", async () => {
    const bin = join(dir, "yt-dlp");
    await writeFile(bin, `#!/bin/sh
env > "${dir}/env"
case "$*" in
  *--dump-single-json*) echo '{"id":"abc","title":"T","duration":4,"subtitles":{"en":[{"ext":"vtt"}]}}';;
  *--write-subs*) for a; do case "$p" in -o) o="$a";; esac; p="$a"; done; printf 'WEBVTT\\n\\n00:01.000 --> 00:02.000\\nHi\\n' > "$(dirname "$o")/c.en.vtt";;
  *) echo "ERROR: unable to download video data: HTTP Error 403: Forbidden" >&2; exit 1;;
esac
`);
    await chmod(bin, 0o755);
    process.env.UCCH_TEST_SECRET = "s3cret";
    const got = await new VideoReader({ ytdlp: bin }).fetch(videoLink("https://youtu.be/abc")!, dir, { picture: true, transcript: true }, who, signal);
    delete process.env.UCCH_TEST_SECRET;
    expect(got.transcript).toBe("[0:01] Hi");
    expect(got.file).toBeNull();
    expect(got.notes.join()).toMatch(/refused it/);
    expect(await readdir(dir)).toContain("youtube-abc.txt");
    expect(await readFile(join(dir, "env"), "utf8")).not.toContain("s3cret");
  });
});
