// Editor open/switch/reopen benchmark.
//
// Run in the browser, on a project's page with the file tree open, after
// creating the fixtures at the project root:
//
//   node scripts/bench-editor.mjs fixtures <workspace dir>   # writes bench-1k.ts, bench-100k.ts, bench-900k.ts
//   node scripts/bench-editor.mjs snippet                    # prints the browser snippet
//
// Paste the snippet into the devtools console (or a browser automation's
// eval). It opens each fixture, switches between them, closes and reopens
// them, RUNS times each, and resolves to the median of every
// `kind/moment/file` from `window.__ucchEditorTimings`
// (`apps/web/src/lib/editor-timing.ts`).
import { writeFileSync } from "node:fs"
import { join } from "node:path"

const FIXTURES = { "bench-1k.ts": 1_000, "bench-100k.ts": 100_000, "bench-900k.ts": 900_000 }

function fixture(bytes) {
  const lines = []
  let size = 0
  for (let i = 0; size < bytes; i++) {
    const line = `export function value${i}(input: number): number { return input * ${i} + ${i % 7} }\n`
    lines.push(line)
    size += line.length
  }
  return lines.join("")
}

const snippet = String.raw`(async () => {
  const RUNS = 10
  const names = ["bench-1k.ts", "bench-100k.ts", "bench-900k.ts"]
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const samples = () => (window.__ucchEditorTimings ??= [])
  const visible = (el) => el.getClientRects().length > 0
  const treeRow = (name) =>
    [...document.querySelectorAll("[data-sidebar=menu-button]")].find((el) => visible(el) && el.textContent.trim() === name)
  const tab = (name) => [...document.querySelectorAll("[role=tab]")].find((el) => visible(el) && el.textContent.trim() === name)
  const closeButton = (name) =>
    [...document.querySelectorAll("button")].find((el) => visible(el) && el.textContent.trim() === "Close " + name)
  async function until(name, kinds) {
    for (let i = 0; i < 300; i++) {
      if (samples().some((s) => s.path.endsWith(name) && kinds.includes(s.kind) && s.moment === "live" && !s.seen)) {
        for (const s of samples()) if (s.path.endsWith(name)) s.seen = true
        return
      }
      await sleep(50)
    }
    throw new Error("timed out: " + kinds + " " + name)
  }
  samples().length = 0
  for (let run = 0; run < RUNS; run++) {
    for (const name of names) {
      treeRow(name).click()
      await until(name, ["open", "reopen"])
      await sleep(300)
    }
    for (const name of names) {
      tab(name).click()
      await until(name, ["switch"])
      await sleep(300)
    }
    for (const name of names) {
      closeButton(name).click()
      await sleep(300)
    }
  }
  const groups = {}
  for (const s of samples()) {
    const key = s.kind + "/" + s.moment + "/" + s.path.split("/").pop()
    ;(groups[key] ??= []).push(s.ms)
  }
  const median = (xs) => { const a = [...xs].sort((x, y) => x - y); return a[Math.floor(a.length / 2)] }
  return Object.fromEntries(Object.entries(groups).sort().map(([k, xs]) => [k, { median: median(xs), n: xs.length }]))
})()`

const [command, dir] = process.argv.slice(2)
if (command === "fixtures") {
  if (!dir) throw new Error("usage: bench-editor.mjs fixtures <workspace dir>")
  for (const [name, bytes] of Object.entries(FIXTURES)) writeFileSync(join(dir, name), fixture(bytes))
  console.log(`wrote ${Object.keys(FIXTURES).join(", ")} to ${dir}`)
} else if (command === "snippet") {
  console.log(snippet)
} else if (command === "run") {
  // node scripts/bench-editor.mjs run <origin> <project path> <email> <password>
  // Headless Chromium through the server's playwright-core; CHROMIUM overrides the binary.
  const [, origin, projectPath, email, password] = process.argv.slice(2)
  const { createRequire } = await import("node:module")
  const require = createRequire(new URL("../apps/server/package.json", import.meta.url))
  const { chromium } = require("playwright-core")
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium", args: ["--no-sandbox"] })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  try {
    page.setDefaultTimeout(90_000)
    const login = await page.request.post(`${origin}/api/auth/login`, { data: { email, password }, headers: { origin } })
    if (!login.ok()) throw new Error(`login failed: ${login.status()}`)
    await page.goto(`${origin}${projectPath}`, { waitUntil: "commit" })
    // Hidden sessions keep their trees mounted: only visible elements count.
    const row = (name) => page.locator("[data-sidebar=menu-button]", { hasText: name }).locator("visible=true").first()
    await page.waitForLoadState("load")
    await page.waitForTimeout(5000)
    if (!(await row("bench-1k.ts").isVisible())) {
      // The session header's Files button, not the rail's (which opens Resources): the rightmost.
      const buttons = page.locator('button[aria-label="Files"]:not([disabled])').locator("visible=true")
      let best = null
      for (const button of await buttons.all()) {
        const box = await button.boundingBox()
        if (box && (!best || box.x > best.x)) best = { x: box.x, button }
      }
      await best.button.click()
    }
    await row("bench-1k.ts").waitFor()
    // A warm-up open, so the editor's chunk and the dev server's compile are not in the numbers.
    await row("bench-1k.ts").click()
    await page.locator(".cm-editor").locator("visible=true").first().waitFor()
    await page.getByRole("button", { name: "Close bench-1k.ts" }).locator("visible=true").click()
    await page.waitForTimeout(1000)
    console.log(JSON.stringify(await page.evaluate(snippet), null, 2))
  } catch (error) {
    // Where it stopped, for whoever runs it next.
    await page.screenshot({ path: process.env.BENCH_FAILURE_SHOT ?? "bench-failure.png" }).catch(() => {})
    throw error
  } finally {
    await browser.close()
  }
} else {
  console.log("usage: bench-editor.mjs fixtures <dir> | snippet | run <origin> <project path> <email> <password>")
}
