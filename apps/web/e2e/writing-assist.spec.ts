import { randomUUID } from "node:crypto";
import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";

import { API, api, COOKIE, newThread } from "./omp-thread";

/**
 * The composer's writing help: underlines and their fixes, the next word,
 * and the next prompt. The browser's own checker is the real one; the model's
 * answers and the finished turn are given here, so nothing is billed.
 *
 *   E2E_BASE_URL=http://localhost:4001 E2E_API=http://127.0.0.1:4001 pnpm --filter @ucch/web e2e writing-assist
 */

let made: { href: string; projectHash: string } | null = null;
async function session(baseURL: string) {
  const thread = await newThread(new URL(baseURL).origin, "writing spec");
  made = thread;
  return thread;
}
// The session this test made, and no other.
test.afterEach(async ({ baseURL }) => {
  if (!made) return;
  await fetch(`${API}/api/projects/${made.projectHash}/sessions/${made.href.split("/").at(-1)}?discard=1`, {
    method: "DELETE",
    headers: { cookie: `ucch_session=${COOKIE}`, origin: new URL(baseURL!).origin },
  });
  made = null;
});

const GUESS = "Run the upload tests and fix any failures";

async function signIn(context: BrowserContext, baseURL: string) {
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL).hostname, path: "/" }]);
}

/** The model's side of the writing help. Returns what it was asked to check. */
async function model(page: Page) {
  const checked: string[][] = [];
  const guessed: string[] = [];
  // A dev account signed in to no provider has no composer.
  await page.route("**/api/threads/*/run-check", (route) => route.fulfill({ json: { refusal: null } }));
  await page.route("**/api/threads/*/check-text", async (route) => {
    const { sentences } = route.request().postDataJSON() as { sentences: string[] };
    checked.push(sentences);
    const fixes = sentences.flatMap((text, sentence) =>
      text.includes("betulkn") ? [{ sentence, wrong: "betulkn", suggestion: "betulkan", reason: "ejaan" }] : [],
    );
    await route.fulfill({ json: { checked: true, fixes } });
  });
  await page.route("**/api/threads/*/next-prompt", async (route) => {
    guessed.push((route.request().postDataJSON() as { turn: string }).turn);
    await route.fulfill({ json: { text: GUESS } });
  });
  return { checked, guessed };
}

/** A finished turn on the thread, sent to this page only. */
async function finishedTurn(page: Page, threadId: string) {
  const turnId = randomUUID();
  const at = new Date().toISOString();
  await page.routeWebSocket(/\/ws\?/, (socket) => {
    const server = socket.connectToServer();
    let subscription: string | null = null;
    socket.onMessage((message) => {
      const frame = JSON.parse(String(message));
      if (frame.kind === "subscribe" && frame.topic.name === "thread" && frame.topic.threadId === threadId) subscription = frame.id;
      server.send(message);
    });
    server.onMessage((message) => {
      socket.send(message);
      const frame = JSON.parse(String(message));
      if (frame.kind !== "ack" || frame.id !== subscription) return;
      const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
      [
        { type: "user.message", threadId, text: "Add a retry button" },
        { type: "turn.started", threadId, turnId },
        { type: "agent.message", threadId, turnId, content: [{ type: "text", text: "Added it." }] },
        { type: "agent.turn_completed", threadId, turnId, stopReason: "end_turn", usage, costUsd: 0 },
      ].forEach((event, i) => socket.send(JSON.stringify({ kind: "push", subscriptionId: subscription, seq: 900 + i, at, event })));
    });
  });
  return turnId;
}

const boxOf = (page: Page) => page.locator("textarea[role=combobox]:visible");
const markOf = (page: Page, word: string) => page.locator("[data-mark]:visible", { hasText: new RegExp(`^${word}$`) });
const ghost = (page: Page) => page.locator("[data-testid=writing-ghost]:visible");
async function pointAt(page: Page, target: Locator) {
  const rect = (await target.boundingBox())!;
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
}
const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};

test("underlines a mistake, fixes it on a click, and undoes", async ({ page, context, baseURL }) => {
  await signIn(context, baseURL!);
  const { checked } = await model(page);
  const { href } = await session(baseURL!);
  await page.goto(href);
  const box = boxOf(page);
  await box.click();
  await box.pressSequentially("😀 please fix teh upload buton in `teh code`, it shows a error now. ");
  await expect(markOf(page, "teh")).toHaveCount(1, { timeout: 60_000 });
  await expect(markOf(page, "buton")).toHaveCount(1);

  // The underline is under the word: the layer sets its text as the box does.
  await pointAt(page, markOf(page, "buton"));
  await expect(page.getByTestId("writing-fix")).toContainText("button");
  await shot(page, "writing-hover");
  await pointAt(page, markOf(page, "teh"));
  await page.mouse.down();
  await page.mouse.up();
  await expect(box).toHaveValue(/please fix the upload buton in `teh code`/);
  await page.keyboard.press("Control+z");
  await expect(box).toHaveValue(/please fix teh upload/);

  // A word told to be left alone.
  await pointAt(page, markOf(page, "buton"));
  await page.getByRole("button", { name: "Ignore word" }).click();
  await expect(markOf(page, "buton")).toHaveCount(0);

  // Malay is the model's: nothing marked before it answers, then its fix, by keyboard.
  await box.fill("");
  await box.pressSequentially("Tolong betulkn butang muat naik ");
  await expect(markOf(page, "betulkn")).toHaveCount(1, { timeout: 10_000 });
  await expect(page.locator("[data-mark]:visible")).toHaveCount(1);
  expect(checked.flat()).toContain("Tolong betulkn butang muat naik");
  await box.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(9, 9));
  await page.keyboard.press("Alt+Enter");
  await expect(box).toHaveValue("Tolong betulkan butang muat naik ");

  // Long text, wrapped and scrolled: the layer keeps the box's lines.
  await box.fill(`${"A line of words that goes on and wraps around the box. ".repeat(60)}Then teh end.`);
  await expect(markOf(page, "teh")).toHaveCount(1, { timeout: 30_000 });
  const [inBox, inLayer] = await box.evaluate((el: HTMLTextAreaElement) => {
    el.scrollTop = el.scrollHeight;
    const layer = el.parentElement!.querySelector<HTMLElement>("[data-testid=writing-layer]")!;
    return [[el.clientWidth, el.scrollHeight], [layer.clientWidth, layer.scrollHeight]];
  });
  expect(inLayer).toEqual(inBox);
  await expect.poll(() => box.evaluate((el: HTMLTextAreaElement) => el.scrollTop - el.parentElement!.querySelector("[data-testid=writing-layer]")!.scrollTop)).toBe(0);
  await shot(page, "writing-long");
  await box.fill("");
});

test("Tab adds the next word, and stays the menu's while one is open", async ({ page, context, baseURL }) => {
  await signIn(context, baseURL!);
  await model(page);
  const { userId } = await api("/api/me");
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key!, value!),
    [`ucch:recent-prompts:${userId}`, JSON.stringify(["run the tests again", "please run the tests now", "run the tests"])],
  );
  const { href } = await session(baseURL!);
  await page.goto(href);
  const box = boxOf(page);
  await box.click();
  await box.pressSequentially("run the ");
  await expect(ghost(page)).toHaveText("tests");
  await shot(page, "writing-word");
  await page.keyboard.press("Tab");
  await expect(box).toHaveValue("run the tests");
  await expect(box).toBeFocused();
  await box.fill("");
  await box.pressSequentially("run the ");
  await page.keyboard.press("Escape");
  await expect(ghost(page)).toHaveCount(0);
  await expect(box).toHaveValue("run the ");

  await box.fill("");
  await box.pressSequentially("run the @");
  await expect(box).toHaveAttribute("aria-expanded", "true");
  await page.waitForTimeout(500);
  await page.keyboard.press("Tab");
  await expect(box).not.toHaveValue("run the @");
  await box.fill("");

  // With nothing to take, Tab moves on.
  await box.pressSequentially("zebra ");
  await page.keyboard.press("Tab");
  await expect(box).not.toBeFocused();
  await box.fill("");
});

test("guesses the next prompt after a turn", async ({ page, context, baseURL }) => {
  await signIn(context, baseURL!);
  const { guessed } = await model(page);
  const { href, threadId } = await session(baseURL!);
  const turn = await finishedTurn(page, threadId);
  await page.goto(href);
  const box = boxOf(page);
  await expect(ghost(page)).toHaveText(GUESS, { timeout: 30_000 });
  expect(guessed).toEqual([turn]);
  await shot(page, "writing-prompt");
  await box.click();
  await page.keyboard.press("Escape");
  await expect(ghost(page)).toHaveCount(0);
  await page.reload();
  await expect(ghost(page)).toHaveText(GUESS, { timeout: 30_000 });
  await box.click();
  await page.keyboard.press("Tab");
  await expect(box).toHaveValue(GUESS);
  await page.keyboard.press("Control+z");
  await expect(box).toHaveValue("");

  // A phone's width, and the dark theme.
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(ghost(page)).toBeVisible();
  const fits = await box.evaluate((el) => {
    const layer = el.parentElement!.querySelector("[data-testid=writing-layer]")!;
    return layer.scrollHeight <= layer.clientHeight + 1;
  });
  expect(fits).toBe(true);
  await shot(page, "writing-phone");
  await page.getByRole("button", { name: "Use the suggested prompt" }).click();
  await expect(box).toHaveValue(GUESS);
  await box.fill("");
});

test("each switch turns its own help off", async ({ page, context, baseURL }) => {
  await signIn(context, baseURL!);
  const { checked, guessed } = await model(page);
  await page.goto("/setting/preferences");
  for (const name of ["Grammar check", "Next word", "Next prompt"]) {
    const toggle = page.getByRole("switch", { name });
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
  }
  await shot(page, "writing-settings");
  const { href, threadId } = await session(baseURL!);
  await finishedTurn(page, threadId);
  await page.goto(href);
  const box = boxOf(page);
  await expect(page.getByText("Added it.")).toBeVisible({ timeout: 30_000 });
  await box.click();
  await box.pressSequentially("please fix teh button ");
  await page.waitForTimeout(3_500);
  await expect(page.locator("[data-mark]:visible")).toHaveCount(0);
  await expect(ghost(page)).toHaveCount(0);
  expect([checked, guessed]).toEqual([[], []]);
  await box.fill("");
});
