#!/usr/bin/env node
/**
 * Browser timings against the target (target.sh up + seed).
 *   node browser.mjs --label base [--runs 5] [--slow]
 * Cold: a fresh profile per page load; bytes are what crossed the wire.
 * Clicks: from the dashboard, once warm-up has settled, and right away ("early").
 * --slow: 10 Mbit/s, 80 ms, CPU 4x slower. Writes $BENCH_DIR/browser-<label>.json.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
const { values: a } = parseArgs({ options: { label: { type: "string" }, runs: { type: "string", default: "5" }, slow: { type: "boolean", default: false } } });
const dir = process.env.BENCH_DIR ?? "/tmp/ucch-opt", base = "http://127.0.0.1:4711";
const { chromium } = createRequire(new URL("../../apps/web/package.json", import.meta.url))("@playwright/test");
const cookie = JSON.parse(readFileSync(`${dir}/out/sessions.json`, "utf8")).users[0].cookie;
const [ws, project, long, short] = readFileSync(`${dir}/out/routes.txt`, "utf8").trim().split("|");
const chat = (s) => `/${ws}/p/${project}/${s}`;
const pages = { dashboard: `/${ws}`, settings: "/setting/account", tasks: `/task/${ws}`, "long chat": chat(long), "short chat": chat(short) };
const isChat = (n) => n.endsWith("chat");
const browser = await chromium.launch({ executablePath: process.env.E2E_CHROME ?? "/usr/bin/chromium", args: ["--no-sandbox"] });
const errors = [];
async function tab() {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const [name, ...v] = cookie.split(";")[0].split("=");
  await context.addCookies([{ name, value: v.join("="), url: base }]);
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable"); await cdp.send("Performance.enable");
  if (a.slow) {
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 80, downloadThroughput: 10e6 / 8, uploadThroughput: 10e6 / 8 });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  }
  const got = { js: 0, all: 0, requests: 0, api: 0 }, url = new Map();
  cdp.on("Network.requestWillBeSent", (e) => { url.set(e.requestId, e.request.url); got.requests++; if (e.request.url.includes("/api/")) got.api++; });
  cdp.on("Network.loadingFinished", (e) => { got.all += e.encodedDataLength; if (/\.js(\?|$)/.test(url.get(e.requestId) ?? "")) got.js += e.encodedDataLength; });
  await page.addInitScript(() => { window.__lcp = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lcp = e.startTime; }).observe({ type: "largest-contentful-paint", buffered: true }); });
  await page.addInitScript(`window.__ready = ${ready}`);
  return { context, page, cdp, got };
}
// Ready: no visible skeleton; a chat also needs its answers and its composer.
const ready = (chatPage) => {
  const main = document.getElementById("main-content"); if (!main) return false;
  const shown = (el) => el.checkVisibility?.() ?? el.offsetParent !== null;
  if ([...main.querySelectorAll('[data-slot="skeleton"]')].some((el) => !el.closest("button") && shown(el))) return false;
  return !chatPage || ([...main.querySelectorAll("textarea,[contenteditable=true]")].some(shown) && /Answer \d+/.test([...main.querySelectorAll("h2")].filter(shown).map((h) => h.textContent).join(" ")));
};
const out = { cold: {}, click: {} };
const add = (o, k, v) => { for (const [m, x] of Object.entries(v)) ((o[k] ??= {})[m] ??= []).push(Math.round(x)); };
for (let i = 0; i < Number(a.runs); i++) {
  for (const [name, path] of Object.entries(pages)) {
    const { context, page, cdp, got } = await tab();
    await page.goto(base + path, { waitUntil: "commit" });
    await page.waitForFunction(ready, isChat(name), { polling: "raf", timeout: 45_000 });
    const readyMs = await page.evaluate(() => performance.now());
    const early = { ...got };
    await page.waitForTimeout(1500);
    const lcp = await page.evaluate(() => window.__lcp);
    const ttfb = await page.evaluate(() => performance.getEntriesByType("navigation")[0].responseStart);
    add(out.cold, name, { ttfb, lcp, ready: readyMs, jsKB: early.js / 1000, allKB: early.all / 1000, requests: early.requests, api: early.api });
    if (name === "long chat") {
      const m = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value]));
      add(out.cold, name, { heapMB: m.JSHeapUsedSize / 1e6 });
    }
    await context.close();
  }
  for (const early of [true, false]) {
    const { context, page } = await tab();
    await page.goto(base + pages.dashboard, { waitUntil: "commit" });
    await page.waitForFunction(ready, false, { polling: "raf", timeout: 45_000 });
    await page.waitForFunction(() => window.next?.router, null, { timeout: 20_000 });
    if (!early) { await page.waitForLoadState("networkidle").catch(() => {}); await page.waitForTimeout(a.slow ? 6000 : 3000); }
    const hops = early ? [["chat, early", chat(short), true]] : [["chat, first", chat(short), true], ["long chat", chat(long), true], ["settings", "/setting/account", false], ["chat, kept", chat(short), true], ["dashboard", `/${ws}`, false]];
    for (const [name, to, c] of hops) {
      const r = await page.evaluate(async ([to, c]) => {
        const ready = window.__ready, t = performance.now(); let paint = 0, seen = 0;
        const link = [...document.querySelectorAll(`a[href="${to}"]`)].find((x) => x.offsetParent !== null);
        link ? link.click() : window.next.router.push(to);
        while (performance.now() - t < 30000) {
          await new Promise((r) => requestAnimationFrame(r));
          if (!paint && location.pathname === to) paint = performance.now() - t;
          // A chat is drawn ahead of its address, once the stage shows it.
          if (c && !seen && document.querySelector('[data-session-stage="active"]') && ready(c)) seen = performance.now() - t;
          if (paint && ready(c)) return { ...(c ? { seen } : {}), address: paint, content: performance.now() - t };
        }
        return { address: paint, content: -1 };
      }, [to, c]);
      add(out.click, name, r);
      await page.waitForTimeout(400);
    }
    await context.close();
  }
}
await browser.close();
const med = (v) => v.toSorted((x, y) => x - y)[Math.floor(v.length / 2)];
for (const [kind, rows] of Object.entries(out)) for (const [name, ms] of Object.entries(rows))
  console.log(kind.padEnd(6), name.padEnd(13), Object.entries(ms).map(([k, v]) => `${k}=${med(v)}[${Math.min(...v)}-${Math.max(...v)}]`).join(" "));
if (errors.length) console.log("page errors:", errors.length, [...new Set(errors)].slice(0, 5));
writeFileSync(`${dir}/browser-${a.label}${a.slow ? "-slow" : ""}.json`, JSON.stringify({ ...out, errors }, null, 1));
