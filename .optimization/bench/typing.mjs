#!/usr/bin/env node
/** Typing in a long chat's composer: time from each key to the next painted frame.  typing.mjs [--keys 80] */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";

const require = createRequire(new URL("../../apps/web/package.json", import.meta.url));
const { chromium } = require("@playwright/test");
const { values: a } = parseArgs({ options: { keys: { type: "string", default: "80" } } });
const dir = process.env.BENCH_DIR ?? "/tmp/ucch-opt";
const base = "http://127.0.0.1:4711";
const [ws, project, long] = readFileSync(`${dir}/out/routes.txt`, "utf8").trim().split("|");
const [name, ...value] = JSON.parse(readFileSync(`${dir}/out/sessions.json`, "utf8")).users[0].cookie.split(";")[0].split("=");
const browser = await chromium.launch({ executablePath: process.env.E2E_CHROME ?? "/usr/bin/chromium" });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addCookies([{ name, value: value.join("="), url: base }]);
const page = await context.newPage();
await page.goto(`${base}/${ws}/p/${project}/${long}`);
const box = page.locator("#main-content textarea:visible, #main-content [contenteditable=true]:visible").first();
await box.waitFor({ timeout: 45_000 });
await page.waitForTimeout(4000);
await box.click();
await page.evaluate(() => {
  window.__keys = [];
  document.addEventListener("keydown", () => {
    const t = performance.now();
    requestAnimationFrame(() => setTimeout(() => window.__keys.push(performance.now() - t)));
  }, true);
});
await page.keyboard.type("measure ".repeat(Math.ceil(Number(a.keys) / 8)), { delay: 60 });
await page.waitForTimeout(300);
const ms = (await page.evaluate(() => window.__keys)).toSorted((x, y) => x - y);
await page.keyboard.press("ControlOrMeta+A");
await page.keyboard.press("Delete");
await page.waitForTimeout(800);
console.log(`${ms.length} keys: p50 ${ms[ms.length >> 1].toFixed(0)} ms, p95 ${ms[Math.floor(ms.length * 0.95)].toFixed(0)} ms, max ${ms.at(-1).toFixed(0)} ms`);
await browser.close();
