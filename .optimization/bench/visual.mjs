#!/usr/bin/env node
/**
 * Screenshots of the main pages, light and dark, desktop and phone, and a comparison.
 *   node visual.mjs shoot base     node visual.mjs shoot new     node visual.mjs diff base new
 * The clock is fixed and motion reduced, so two runs of one build match.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const dir = process.env.BENCH_DIR ?? "/tmp/ucch-opt", base = "http://127.0.0.1:4711", root = new URL("../../", import.meta.url).pathname;
const [, , mode, x, y] = process.argv;
if (mode === "diff") {
  const pkg = readdirSync(`${root}node_modules/.pnpm`).find((n) => n.startsWith("sharp@"));
  const sharp = createRequire(`${root}node_modules/.pnpm/${pkg}/node_modules/sharp/package.json`)("sharp");
  let bad = 0;
  for (const f of readdirSync(`${dir}/shots-${x}`)) {
    const [p, q] = await Promise.all([x, y].map((l) => sharp(`${dir}/shots-${l}/${f}`).removeAlpha().raw().toBuffer({ resolveWithObject: true })));
    if (p.info.width !== q.info.width || p.info.height !== q.info.height) { console.log("SIZE", f); bad++; continue; }
    // A pixel matches when it equals one in the same place or a row above or below: a chat's scroll position rounds either way.
    const row = p.info.width * 3, near = (i, j) => [0, 1, 2].every((c) => Math.abs(p.data[i + c] - (q.data[j + c] ?? 999)) <= 24);
    let n = 0; for (let i = 0; i < p.data.length; i += 3) if (!near(i, i) && !near(i, i + row) && !near(i, i - row)) n++;
    const share = (300 * n) / p.data.length; if (share > 0.1) { bad++; console.log("DIFFERENT", f, `${share.toFixed(2)}%`); }
  }
  console.log(bad ? `${bad} screenshots differ` : "all screenshots match"); process.exit(bad ? 1 : 0);
}
const { chromium } = createRequire(`${root}apps/web/package.json`)("@playwright/test");
const cookie = JSON.parse(readFileSync(`${dir}/out/sessions.json`, "utf8")).users[0].cookie;
const [ws, p, long, short] = readFileSync(`${dir}/out/routes.txt`, "utf8").trim().split("|");
const pages = { login: "/login", dashboard: `/${ws}`, account: "/setting/account", appearance: "/setting/appearance", tasks: `/task/${ws}`, docs: `/${ws}/p/${p}/documentation`, members: `/${ws}/workspace-settings/members`, chat: `/${ws}/p/${p}/${short}`, "long-chat": `/${ws}/p/${p}/${long}` };
mkdirSync(`${dir}/shots-${x}`, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.E2E_CHROME ?? "/usr/bin/chromium", args: ["--no-sandbox"] });
const jobs = Object.entries(pages).flatMap(([n, path]) => ["light", "dark"].flatMap((c) => [["desktop", 1440, 900], ["phone", 390, 844]].map(([s, width, height]) => ({ n, path, c, s, width, height }))));
// Chats one at a time: two tabs on one chat tell each other "Typing in another window".
const chats = jobs.filter((j) => j.n.endsWith("chat")), rest = jobs.filter((j) => !j.n.endsWith("chat"));
await Promise.all([chats, rest, rest, rest].map(async (lane) => {
  for (let j; (j = lane.shift()); ) {
    const context = await browser.newContext({ viewport: { width: j.width, height: j.height }, colorScheme: j.c, reducedMotion: "reduce" });
    const [k, ...v] = cookie.split(";")[0].split("=");
    if (j.n !== "login") await context.addCookies([{ name: k, value: v.join("="), url: base }]);
    const page = await context.newPage(); await page.clock.setFixedTime(new Date("2027-01-02T12:00:00Z"));
    await page.goto(base + j.path); await page.waitForTimeout(2500);
    // Taken once two frames a second apart are the same.
    const shot = () => page.screenshot({ animations: "disabled", caret: "hide" });
    let last = await shot();
    for (let i = 0; i < 8; i++) { await page.waitForTimeout(1000); const next = await shot(); const same = next.equals(last); last = next; if (same) break; if (i === 7) console.log("never settled", j.n, j.s, j.c); }
    writeFileSync(`${dir}/shots-${x}/${j.n}-${j.s}-${j.c}.png`, last);
    await context.close();
  }
}));
await browser.close(); console.log(readdirSync(`${dir}/shots-${x}`).length, "screenshots");
