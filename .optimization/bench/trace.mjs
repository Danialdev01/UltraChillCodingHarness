#!/usr/bin/env node
/**
 * Where the browser's main thread spends a chat click: style, layout, paint, script.
 *   node trace.mjs [--still]      --still: reduced motion
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const dir = process.env.BENCH_DIR ?? "/tmp/ucch-opt", base = "http://127.0.0.1:4711", still = process.argv.includes("--still");
const { chromium } = createRequire(new URL("../../apps/web/package.json", import.meta.url))("@playwright/test");
const cookie = JSON.parse(readFileSync(`${dir}/out/sessions.json`, "utf8")).users[0].cookie;
const [ws, p, long, short] = readFileSync(`${dir}/out/routes.txt`, "utf8").trim().split("|");
const browser = await chromium.launch({ executablePath: process.env.E2E_CHROME ?? "/usr/bin/chromium", args: ["--no-sandbox"] });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: still ? "reduce" : "no-preference" });
const [k, ...v] = cookie.split(";")[0].split("="); await context.addCookies([{ name: k, value: v.join("="), url: base }]);
const page = await context.newPage(); const cdp = await context.newCDPSession(page);
await page.goto(`${base}/${ws}`); await page.waitForTimeout(8000);
const traced = async (name, act) => {
  const events = []; const on = (e) => events.push(...e.value); cdp.on("Tracing.dataCollected", on);
  await cdp.send("Tracing.start", { transferMode: "ReportEvents", traceConfig: { includedCategories: ["devtools.timeline", "blink.user_timing"] } });
  const wall = await act(); await cdp.send("Tracing.end"); await new Promise((r) => cdp.once("Tracing.tracingComplete", r)); cdp.off("Tracing.dataCollected", on);
  // Self time per kind, on the page's main thread (the one that runs most tasks).
  const x = events.filter((e) => e.ph === "X" && e.dur), threads = {}; for (const e of x) threads[`${e.pid}:${e.tid}`] = (threads[`${e.pid}:${e.tid}`] ?? 0) + (e.name === "FunctionCall" ? e.dur : 0);
  const main = Object.entries(threads).sort((a, b) => b[1] - a[1])[0][0], mine = x.filter((e) => `${e.pid}:${e.tid}` === main).sort((a, b) => a.ts - b.ts || b.dur - a.dur);
  const self = {}, count = {}, stack = [];
  for (const e of mine) { while (stack.length && stack.at(-1).ts + stack.at(-1).dur <= e.ts) stack.pop(); if (stack.length) self[stack.at(-1).name] -= e.dur; self[e.name] = (self[e.name] ?? 0) + e.dur; count[e.name] = (count[e.name] ?? 0) + 1; stack.push(e); }
  console.log(name.padEnd(11), wall, Object.entries(self).sort((a, b) => b[1] - a[1]).slice(0, 9).map(([n, d]) => `${n}=${Math.round(d / 1000)}(${count[n]})`).join(" "));
};
const go = (to) => () => page.evaluate(async (to) => {
  const t = performance.now(), link = [...document.querySelectorAll(`a[href="${to}"]`)].find((x) => x.offsetParent);
  link ? link.click() : window.next.router.push(to); let url = 0, seen = 0;
  while ((!url || !seen) && performance.now() - t < 8000) {
    await new Promise((r) => requestAnimationFrame(r));
    if (!url && location.pathname === to) url = performance.now() - t;
    if (!seen && [...document.querySelectorAll('[data-session-stage="active"] textarea,[data-session-stage="active"] [contenteditable=true]')].some((x) => x.checkVisibility())) seen = performance.now() - t;
  }
  await new Promise((r) => setTimeout(r, 1000)); return `chat on screen ${Math.round(seen)} ms, address ${Math.round(url)} ms;`;
}, to);
await traced("idle 2 s", async () => { await page.waitForTimeout(2000); return ""; });
await traced("first chat", go(`/${ws}/p/${p}/${short}`));
await traced("long chat", go(`/${ws}/p/${p}/${long}`));
await traced("kept chat", go(`/${ws}/p/${p}/${short}`));
await browser.close();
