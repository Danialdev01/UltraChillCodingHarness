import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { findChromium } from "./executable.js";
import { findFfmpeg } from "./recorder.js";
import { addressOf, BrowserManager, type BrowserScope } from "./manager.js";

/**
 * Real Chromium against a local page. Skipped where no Chromium is
 * installed; the image has one (`apt chromium`).
 */
const executable = await findChromium(process.env.BROWSER_EXECUTABLE ?? null);
const ffmpeg = await findFfmpeg();

const PAGE = `<!doctype html><html lang="en"><head><title>Fixture</title>
<meta name="description" content="A test page">
<style>:root{--brand:#3355ff;--gap:12px} body{margin:0;font-family:Georgia,serif;color:#222}
header{display:flex;justify-content:space-between;gap:var(--gap);padding:16px;background:#3355ff;color:#fff}
.card{border-radius:8px;box-shadow:0 1px 2px #0003;padding:24px;margin:16px}
@media (max-width: 600px){header{flex-direction:column}}</style></head>
<body><header><h1>Shop</h1><nav><a href="/about">About</a> <a href="https://example.com/x">Out</a></nav></header>
<main class="card"><h2>Sign in</h2><label>Email <input id="email" name="email"></label>
<button id="go" onclick="document.getElementById('out').textContent='hello '+document.getElementById('email').value;document.cookie='who='+document.getElementById('email').value+';max-age=3600';console.log('signed in')">Go</button>
<p id="out"></p>
<table><tr><th>Item</th><th>Price</th></tr><tr><td>Tea</td><td>3</td></tr></table></main></body></html>`;

/** Motion of every kind the motion tool tells apart. */
const MOTION = `<!doctype html><html><head><title>Motion</title><style>
body{margin:0;font-family:sans-serif;height:3000px}
@keyframes spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}
.spinner{position:absolute;top:20px;left:20px;width:80px;height:80px;background:#e33;animation:spin 1000ms linear infinite}
.card{position:absolute;top:20px;left:160px;width:120px;height:80px;background:#36c;transition:transform 400ms ease-out}
.card:hover{transform:scale(1.2)}
#js{position:absolute;top:20px;left:340px;width:60px;height:60px;background:#3a3}
#waapi{position:absolute;top:20px;left:440px;width:60px;height:60px;background:#c3c}
@keyframes grow{from{opacity:0;transform:translateY(80px)}to{opacity:1;transform:none}}
#reveal{position:absolute;top:1800px;left:20px;width:300px;height:200px;background:#fa0;
  animation:grow linear both;animation-timeline:view();animation-range:entry 0% cover 50%}
</style></head><body>
<div class="spinner"></div><button class="card">Hover me</button><div id="js"></div><div id="waapi"></div><div id="reveal"></div>
<script>
document.getElementById("waapi").animate([{opacity:1},{opacity:0.2}],{duration:800,iterations:Infinity,direction:"alternate"});
const el=document.getElementById("js");let t=0;
(function loop(){t+=1;el.style.transform="translateX("+(t%100)+"px)";requestAnimationFrame(loop)})();
</script></body></html>`;

let server: Server;
let base: string;
let worktree: string;
let stateDir: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/slow") {
      setTimeout(() => res.end("<title>slow</title>slow"), 300);
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end(req.url === "/about" ? "<title>About</title><h1>About us</h1>" : req.url === "/motion" ? MOTION : PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  worktree = await mkdtemp(join(tmpdir(), "ucch-browser-wt-"));
  stateDir = await mkdtemp(join(tmpdir(), "ucch-browser-state-"));
});

afterAll(async () => {
  server?.close();
  await rm(worktree, { recursive: true, force: true });
  await rm(stateDir, { recursive: true, force: true });
});

describe.skipIf(!executable)("BrowserManager", () => {
  const manager = () =>
    new BrowserManager({
      executablePath: executable!,
      stateDir,
      refuse: async (url) => (url.hostname === "blocked.test" || url.hostname === "example.com" ? "a test block" : null),
    });
  const a = (): BrowserScope => ({ projectId: "p1", agentId: "agent-aaaaaaaa", worktree });
  const b = (): BrowserScope => ({ projectId: "p1", agentId: "agent-bbbbbbbb", worktree });

  it("opens a page, acts on refs from the snapshot, and scrapes it", async () => {
    const m = manager();
    try {
      const opened = await m.call(a(), "browser_open", { session: null, url: base, new_tab: null, viewport: null });
      expect(opened.isError).toBeFalsy();
      expect(opened.text).toContain("Opened tab t1");
      const ref = /textbox "Email" \[ref=(\w+)\]/.exec(opened.text)?.[1];
      expect(ref).toBeTruthy();

      const filled = await m.call(a(), "browser_act", { session: null, tab: null, action: "fill", ref, selector: null, text: "ada@x.test", key: null, values: null, target_ref: null, delta_y: null, timeout_ms: null });
      expect(filled.isError).toBeFalsy();
      const button = /button "Go" \[ref=(\w+)\]/.exec(filled.text)?.[1];
      const clicked = await m.call(a(), "browser_act", { session: null, tab: null, action: "click", ref: button, selector: null, text: null, key: null, values: null, target_ref: null, delta_y: null, timeout_ms: null });
      expect(clicked.text).toContain("hello ada@x.test");

      const md = await m.call(a(), "browser_extract", { session: null, tab: null, format: "markdown", selector: null, max_chars: null });
      expect(md.text).toContain("# Shop");
      expect(md.text).toContain("| Item | Price |");
      const links = await m.call(a(), "browser_extract", { session: null, tab: null, format: "links", selector: null, max_chars: null });
      expect(links.text).toContain(`[About](${base}/about)`);
      const meta = await m.call(a(), "browser_extract", { session: null, tab: null, format: "meta", selector: null, max_chars: null });
      expect(meta.text).toContain("A test page");

      const evaluated = await m.call(a(), "browser_eval", { session: null, tab: null, script: "return document.title" });
      expect(evaluated.text).toContain('"Fixture"');
      const logs = await m.call(a(), "browser_logs", { session: null, tab: null, kind: null, since: null });
      expect(logs.text).toContain("signed in");
    } finally {
      await m.close();
    }
  }, 60_000);

  it("screenshots, captures the design, and diffs images", async () => {
    const m = manager();
    try {
      await m.call(a(), "browser_open", { session: null, url: base, new_tab: null, viewport: "desktop" });
      const shot = await m.call(a(), "browser_screenshot", { session: null, tab: null, full_page: false, ref: null, selector: null, viewport: null, name: "home" });
      expect(shot.isError).toBeFalsy();
      expect(shot.images?.[0]?.path).toBe(join(".agent", "session", "shots", "home.png"));
      expect((await stat(join(worktree, ".agent/session/shots/home.png"))).size).toBeGreaterThan(1000);

      const original = await readFile(join(worktree, ".agent/session/shots/home.png"));
      expect(original.readUInt32BE(16)).toBe(1440);
      const preview = Buffer.from(shot.images![0]!.data, "base64");
      expect([preview.readUInt32BE(16), preview.readUInt32BE(20)]).toEqual([1280, 800]);
      expect(shot.text).toContain("1.1250");
      const full = await m.call(a(), "browser_screenshot", {
        session: null, tab: null, full_page: false, ref: null, selector: null, viewport: null, name: "full", detail: "full",
      });
      expect(Buffer.from(full.images![0]!.data, "base64").readUInt32BE(16)).toBe(1440);

      const design = await m.call(a(), "browser_design", { session: null, tab: null, selector: null, depth: 4, html: true, name: "fixture" });
      expect(design.isError).toBeFalsy();
      expect(design.text).toContain("#3355ff");
      expect(design.text).toContain("--brand: #3355ff");
      expect(design.text).toContain("Georgia");
      expect(design.text).toContain("max 600px");
      expect(design.text).toMatch(/header .*\{flex row.*justify space-between/);
      const html = await readFile(join(worktree, ".agent/session/designs/fixture.html"), "utf8");
      expect(html).toContain("justify-content:space-between");
      expect(html).not.toContain("onclick");

      const same = await m.call(a(), "browser_compare", { baseline: ".agent/session/shots/home.png", candidate: null, session: null, tab: null, full_page: false, threshold: null });
      expect(same.text).toContain("0.00% of pixels differ");
      await m.call(a(), "browser_eval", { session: null, tab: null, script: "document.querySelector('header').style.background = '#ff0000'" });
      const changed = await m.call(a(), "browser_compare", { baseline: ".agent/session/shots/home.png", candidate: null, session: null, tab: null, full_page: false, threshold: null });
      expect(Number(/([\d.]+)% of pixels differ/.exec(changed.text)?.[1])).toBeGreaterThan(1);
      expect(changed.images).toHaveLength(1);

      const outside = await m.call(a(), "browser_compare", { baseline: "../../etc/passwd", candidate: null, session: null, tab: null, full_page: false, threshold: null });
      expect(outside.isError).toBe(true);
    } finally {
      await m.close();
    }
  }, 60_000);

  it("shares a named session between agents and keeps private ones apart", async () => {
    const m = manager();
    try {
      await m.call(a(), "browser_open", { session: "demo", url: base, new_tab: null, viewport: null });
      await m.call(a(), "browser_act", { session: "demo", tab: null, action: "fill", ref: null, selector: "#email", text: "shared", key: null, values: null, target_ref: null, delta_y: null, timeout_ms: null });
      await m.call(a(), "browser_act", { session: "demo", tab: null, action: "click", ref: null, selector: "#go", text: null, key: null, values: null, target_ref: null, delta_y: null, timeout_ms: null });

      // B joins: its own tab, the same cookies.
      const joined = await m.call(b(), "browser_open", { session: "demo", url: base, new_tab: null, viewport: null });
      expect(joined.text).toContain("Opened tab t2");
      const cookie = await m.call(b(), "browser_eval", { session: "demo", tab: null, script: "return document.cookie" });
      expect(cookie.text).toContain("who=shared");
      const listed = await m.call(b(), "browser_tabs", { session: null, action: null, tab: null });
      expect(listed.text).toContain("shared session demo");
      expect(listed.text).toMatch(/t1 .*opened by agent agent-aa/);

      // A's private session is A's alone.
      await m.call(a(), "browser_open", { session: null, url: base, new_tab: null, viewport: null });
      const privateCookie = await m.call(a(), "browser_eval", { session: null, tab: null, script: "return document.cookie" });
      expect(privateCookie.text).not.toContain("who=shared");
      const intrude = await m.call(b(), "browser_open", { session: "private-agent-aa", url: null, new_tab: null, viewport: null });
      expect(intrude.isError).toBe(true);

      // A person takes t1: agents can read it but not act on it.
      m.control("p1", "demo", "t1", "user-1", true);
      const refused = await m.call(b(), "browser_act", { session: "demo", tab: "t1", action: "click", ref: null, selector: "#go", text: null, key: null, values: null, target_ref: null, delta_y: null, timeout_ms: null });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("A person is controlling tab t1");
      const read = await m.call(b(), "browser_snapshot", { session: "demo", tab: "t1", selector: null });
      expect(read.isError).toBeFalsy();
      await m.input("p1", "demo", "t1", "user-1", { type: "navigate", url: `${base}/about` });
      m.control("p1", "demo", "t1", "user-1", false);
      const after = await m.call(b(), "browser_snapshot", { session: "demo", tab: "t1", selector: null });
      expect(after.text).toContain("About us");
    } finally {
      await m.close();
    }
  }, 60_000);

  it("serialises calls on one tab", async () => {
    const m = manager();
    try {
      await m.call(a(), "browser_open", { session: "lock", url: base, new_tab: null, viewport: null });
      const order: string[] = [];
      await Promise.all([
        m.call(a(), "browser_navigate", { session: "lock", tab: "t1", url: `${base}/slow`, action: null, wait_until: null }).then(() => order.push("nav")),
        new Promise((r) => setTimeout(r, 50)).then(() => m.call(b(), "browser_eval", { session: "lock", tab: "t1", script: "return location.pathname" })).then((r) => order.push(r.text.includes("/slow") ? "eval-after" : "eval-before")),
      ]);
      expect(order).toEqual(["nav", "eval-after"]);
    } finally {
      await m.close();
    }
  }, 60_000);

  it("refuses what the policy blocks and bad schemes", async () => {
    const m = manager();
    try {
      const blocked = await m.call(a(), "browser_open", { session: null, url: "http://blocked.test/", new_tab: null, viewport: null });
      expect(blocked.text).toMatch(/HTTP 403|Blocked by the harness/);
      const file = await m.call(a(), "browser_navigate", { session: null, tab: null, url: "file:///etc/passwd", action: "goto", wait_until: null });
      expect(file.isError).toBe(true);
      const bad = await m.call(a(), "browser_open", { session: "has space", url: null, new_tab: null, viewport: null });
      expect(bad.isError).toBe(true);
    } finally {
      await m.close();
    }
  }, 60_000);

  it("keeps a session's cookies across a restart", async () => {
    const first = manager();
    await first.call(a(), "browser_open", { session: "keep", url: base, new_tab: null, viewport: null });
    await first.call(a(), "browser_eval", { session: "keep", tab: null, script: "document.cookie = 'kept=yes; max-age=3600'" });
    await first.close();
    const second = manager();
    try {
      await second.call(b(), "browser_open", { session: "keep", url: base, new_tab: null, viewport: null });
      const cookie = await second.call(b(), "browser_eval", { session: "keep", tab: null, script: "return document.cookie" });
      expect(cookie.text).toContain("kept=yes");
    } finally {
      await second.close();
    }
  }, 60_000);

  it("streams frames to a watcher", async () => {
    const m = manager();
    try {
      await m.call(a(), "browser_open", { session: "watch", url: base, new_tab: null, viewport: null });
      const frames: number[] = [];
      const stop = await m.watch("p1", "watch", "t1", (frame) => frames.push(frame.width));
      await new Promise((r) => setTimeout(r, 1500));
      stop();
      expect(frames.length).toBeGreaterThan(0);
      expect(frames[0]).toBe(1280);
      expect(m.list("p1")[0]?.tabs[0]?.url).toContain(base);
    } finally {
      await m.close();
    }
  }, 60_000);

  it("reclaims idle sessions for memory, but not a watched one or one used just now", async () => {
    const m = manager();
    try {
      await m.call(a(), "browser_open", { session: "idle", url: base, new_tab: null, viewport: null });
      await m.call(a(), "browser_open", { session: "watched", url: base, new_tab: null, viewport: null });
      const stop = await m.watch("p1", "watched", "t1", () => {});
      // Just used: too fresh to close.
      expect(await m.reclaim()).toBe(0);
      expect(await m.reclaim(0)).toBe(1);
      expect(m.list("p1").map((s) => s.name)).toEqual(["watched"]);
      stop();
    } finally {
      await m.close();
    }
  }, 60_000);

  it("opens named tabs the agent may use, within one limit for both", async () => {
    const m = new BrowserManager({ executablePath: executable!, stateDir, tabLimit: async () => 3 });
    try {
      const opened = await m.humanTab(a(), null, base, "Shop front");
      expect(m.ownsTabs(a().agentId)).toBe(true);
      expect(m.list("p1")[0]).toMatchObject({ shared: false, owner: a().agentId, tabs: [{ id: opened.tab, name: "Shop front", controlledBy: null }] });
      const reused = await m.call(a(), "browser_open", { session: null, url: null, new_tab: null, viewport: null });
      expect(reused.text).toContain(`Opened tab ${opened.tab}`);
      const acted = await m.call(a(), "browser_act", { session: null, tab: opened.tab, action: "click", ref: null, selector: "#go", text: null, key: null, values: null, target_ref: null, delta_y: null, timeout_ms: null });
      expect(acted.isError).toBeFalsy();
      const listed = await m.call(a(), "browser_tabs", { session: null, action: null, tab: null });
      expect(listed.text).toContain('"Shop front"');

      // A bad address or a dead one leaves no tab behind.
      await expect(m.humanTab(a(), null, "file:///etc/passwd", null)).rejects.toThrow(/http/);
      await expect(m.humanTab(a(), null, "http://127.0.0.1:9/", null)).rejects.toThrow(/Could not open/);
      expect(m.tabsOf("p1", a().agentId)).toBe(1);

      // One tab, limit three: of four opened at once, two fit, shared sessions counted too.
      const results = await Promise.all([
        m.call(a(), "browser_open", { session: null, url: base, new_tab: true, viewport: null }),
        m.call(a(), "browser_open", { session: "limits", url: base, new_tab: true, viewport: null }),
        m.humanTab(a(), null, base, null).then(() => ({ isError: false }), () => ({ isError: true })),
        m.call(a(), "browser_open", { session: null, url: base, new_tab: true, viewport: null }),
      ]);
      expect(results.filter((r) => !r.isError)).toHaveLength(2);
      expect(m.tabsOf("p1", a().agentId)).toBe(3);
      // Another agent has its own allowance; a popup does not get past this one's.
      expect((await m.call(b(), "browser_open", { session: null, url: base, new_tab: null, viewport: null })).isError).toBeFalsy();
      await m.call(a(), "browser_eval", { session: null, tab: opened.tab, script: "window.open('/about')" });
      await new Promise((r) => setTimeout(r, 1000));
      expect(m.tabsOf("p1", a().agentId)).toBe(3);
    } finally {
      await m.close();
    }
  }, 60_000);

  it("captures a tab for marking up, and resizes it", async () => {
    const m = manager();
    try {
      const { session, tab } = await m.humanTab(a(), null, base, null);
      await m.call(a(), "browser_act", { session: null, tab, action: "fill", ref: null, selector: "#email", text: "secret@x.test", key: null, values: null, target_ref: null, delta_y: null, timeout_ms: null });
      await m.resize("p1", session, tab, "user-1", 390, 844);
      const capture = await m.annotate("p1", session, tab);
      expect(capture.viewport).toEqual({ width: 390, height: 844 });
      expect(capture.title).toBe("Fixture");
      const png = Buffer.from(capture.image, "base64");
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([390, 844]);
      const go = capture.elements.find((e) => e.selector === "#go");
      expect(go).toMatchObject({ tag: "button", text: "Go" });
      expect(go!.styles.position).toBe("static");
      expect(JSON.stringify(capture.elements)).not.toContain("secret@x.test");
      const header = capture.elements.find((e) => e.tag === "header")!;
      expect(header.styles["background-color"]).toBe("rgb(51, 85, 255)");
      m.control("p1", session, tab, "user-2", true);
      await expect(m.resize("p1", session, tab, "user-1", 800, 600)).rejects.toThrow(/Someone else/);
    } finally {
      await m.close();
    }
  }, 60_000);

  const motionArgs = {
    session: null,
    tab: null,
    ref: null,
    selector: null,
    viewport: null,
    trigger: null,
    count: null,
    duration_ms: null,
    timing: null,
    from_y: null,
    to_y: null,
    settle_ms: null,
    reduced_motion: null,
  };

  it("inspects motion: CSS animations, transitions, Web Animations, scroll timelines and JS", async () => {
    const m = manager();
    try {
      await m.call(a(), "browser_open", { session: null, url: `${base}/motion`, new_tab: null, viewport: { width: 1000, height: 700 } });
      const seen = await m.call(a(), "browser_motion", { ...motionArgs, mode: "inspect", duration_ms: 600 });
      expect(seen.isError).toBeFalsy();
      expect(seen.text).toContain('CSSAnimation "spin" on body > div.spinner');
      expect(seen.text).toContain("rotate(360deg)");
      expect(seen.text).toMatch(/Animation on div#waapi/);
      expect(seen.text).toMatch(/CSSAnimation "grow" on div#reveal.*timeline view\(/);
      expect(seen.text).toContain("div#js ×");
      expect(seen.text).toContain("a JS animation loop is running");

      const hovered = await m.call(a(), "browser_motion", { ...motionArgs, mode: "inspect", selector: ".card", trigger: "hover", duration_ms: 200 });
      expect(hovered.text).toMatch(/CSSTransition "transform" on body > button\.card/);
    } finally {
      await m.close();
    }
  }, 60_000);

  it("says once that an outside page moves, so the person is asked about recording it", async () => {
    const outside = new BrowserManager({ executablePath: executable!, stateDir, refuse: async () => null, isExternal: () => true });
    const own = manager();
    const open = (m: BrowserManager, url: string) => m.call(a(), "browser_open", { session: null, url, new_tab: null, viewport: null });
    try {
      expect((await open(outside, `${base}/about`)).text).not.toContain("This page moves");
      const first = (await open(outside, `${base}/motion`)).text;
      expect(first).toContain("This page moves");
      expect(first).toContain("ask them");
      expect((await open(outside, `${base}/motion`)).text).not.toContain("This page moves");
      expect((await open(own, `${base}/motion`)).text).not.toContain("This page moves");
    } finally {
      await outside.close();
      await own.close();
    }
  }, 60_000);

  it("captures seeked frames of a CSS animation and steps a scroll", async () => {
    const m = manager();
    try {
      await m.call(a(), "browser_open", { session: null, url: `${base}/motion`, new_tab: null, viewport: { width: 1000, height: 700 } });
      const frames = await m.call(a(), "browser_motion", { ...motionArgs, mode: "frames", selector: ".spinner", count: 4 });
      expect(frames.isError, frames.text).toBeFalsy();
      expect(frames.text).toContain("Seeked 1 paused animation(s) through 0–1000ms in 4 frames");
      expect(frames.text).toMatch(/[34] of 4 frames differ/);
      expect(frames.images?.[0]?.path).toMatch(/^\.agent\/session\/motion\/127\.0\.0\.1-frames-.*\/sheet\.png$/);
      await stat(join(worktree, frames.images![0]!.path.replace("sheet.png", "04.png")));

      const js = await m.call(a(), "browser_motion", { ...motionArgs, mode: "frames", selector: "#js", count: 3, duration_ms: 300 });
      expect(js.text).toContain("in real time");

      const scrolled = await m.call(a(), "browser_motion", { ...motionArgs, mode: "scroll", selector: "#reveal", count: 5 });
      expect(scrolled.isError).toBeFalsy();
      expect(scrolled.text.match(/^\d\. y=/gm)).toHaveLength(5);
      expect(scrolled.text).toMatch(/div#reveal: (transform|opacity)/);
    } finally {
      await m.close();
    }
  }, 60_000);

  it.skipIf(!ffmpeg)("records a scrolling clip, and a start/stop across a viewport change, as WebM", async () => {
    const m = manager();
    try {
      await m.call(a(), "browser_open", { session: null, url: `${base}/motion`, new_tab: null, viewport: "mobile" });
      const clip = await m.call(a(), "browser_record", { session: null, tab: null, action: "clip", seconds: 2, scroll: true, name: "scroll" });
      expect(clip.isError, clip.text).toBeFalsy();
      expect(clip.text).toContain("Saved .agent/session/videos/scroll.webm");
      expect(clip.text).toContain("![recording](.agent/session/videos/scroll.webm)");
      const probe = (file: string) =>
        execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,width,height:format=duration", "-of", "json", join(worktree, file)]).toString();
      const info = JSON.parse(probe(".agent/session/videos/scroll.webm"));
      expect(info.streams[0].codec_name).toBe("vp9");
      expect(info.streams[0].width).toBe(390);
      expect(Number(info.format.duration)).toBeGreaterThan(1.2);

      const started = await m.call(a(), "browser_record", { session: null, tab: null, action: "start", seconds: null, scroll: null, name: "flow" });
      expect(started.isError, started.text).toBeFalsy();
      const again = await m.call(a(), "browser_record", { session: null, tab: null, action: "clip", seconds: 1, scroll: null, name: null });
      expect(again.text).toContain("already being recorded");
      await m.call(a(), "browser_screenshot", { session: null, tab: null, ref: null, selector: null, full_page: null, viewport: "desktop", name: null });
      await new Promise((r) => setTimeout(r, 800));
      const stopped = await m.call(a(), "browser_record", { session: null, tab: null, action: "stop", seconds: null, scroll: null, name: null });
      expect(stopped.isError, stopped.text).toBeFalsy();
      expect(JSON.parse(probe(".agent/session/videos/flow.webm")).streams[0].width).toBe(390);

      const none = await m.call(a(), "browser_record", { session: null, tab: null, action: "stop", seconds: null, scroll: null, name: null });
      expect(none.text).toContain("is not being recorded");
    } finally {
      await m.close();
    }
  }, 60_000);
});

describe.skipIf(!executable)("BrowserManager.renderHtml", () => {
  it("draws a document at its size and scale, with its scripts run and plain http refused", async () => {
    let hits = 0;
    const local = createServer((_req, res) => {
      hits++;
      res.end("x");
    });
    await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
    const port = (local.address() as { port: number }).port;
    const m = new BrowserManager({ executablePath: executable!, stateDir });
    try {
      const html = `<!doctype html><html><body style="margin:0"><div id="box" style="width:100%;height:100vh"></div>
<img src="http://127.0.0.1:${port}/a.png"><script>document.getElementById("box").style.background="rgb(255,0,0)"</script></body></html>`;
      const png = await m.renderHtml("p1", html, { width: 40, height: 30, pixelRatio: 2 });
      expect([...png.subarray(1, 4)].map((c) => String.fromCharCode(c)).join("")).toBe("PNG");
      // IHDR: the width and height at the pixel ratio.
      expect(png.readUInt32BE(16)).toBe(80);
      expect(png.readUInt32BE(20)).toBe(60);
      const red = await m.scratch((page) =>
        page.evaluate(async (data) => {
          const img = new Image();
          img.src = data;
          await img.decode();
          const canvas = document.createElement("canvas");
          canvas.width = img.width;
          canvas.height = img.height;
          const ctx = canvas.getContext("2d")!;
          ctx.drawImage(img, 0, 0);
          return [...ctx.getImageData(10, 10, 1, 1).data];
        }, `data:image/png;base64,${png.toString("base64")}`),
      );
      expect(red.slice(0, 3)).toEqual([255, 0, 0]);
      expect(hits).toBe(0);
    } finally {
      await m.close();
      local.close();
    }
  }, 60_000);
});

describe("addressOf", () => {
  it("fills in the scheme: https, or http on this machine", () => {
    expect(addressOf("example.com/a")).toBe("https://example.com/a");
    expect(addressOf(" localhost:5173/x ")).toBe("http://localhost:5173/x");
    expect(addressOf("127.0.0.1:3000")).toBe("http://127.0.0.1:3000/");
    expect(addressOf("example.com:8080")).toBe("https://example.com:8080/");
    expect(addressOf("http://example.com")).toBe("http://example.com/");
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "http://", ""]) expect(() => addressOf(bad)).toThrow();
  });
});
