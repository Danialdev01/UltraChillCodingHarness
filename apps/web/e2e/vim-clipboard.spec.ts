import { expect, test, type Page } from "@playwright/test";
import { API, COOKIE, newThread } from "./omp-thread";

/**
 * Vim mode's yank, delete and paste through the system clipboard, in the real
 * editor. It also catches a vim library update that moves the two internals
 * `vim-clipboard.ts` relies on.
 *
 *   pnpm --filter @ucch/web exec playwright test vim-clipboard
 */

const ORIGINAL = "one\ntwo\nthree\n";

let place: { href: string; projectHash: string };
let path: string;

const fileUrl = () => `${API}/api/projects/${place.projectHash}/file`;
const headers = { cookie: `ucch_session=${COOKIE}`, origin: API, "content-type": "application/json" };

test.beforeAll(async ({ baseURL }) => {
  place = await newThread(new URL(baseURL!).origin, "vim clipboard spec");
});

test.beforeEach(async ({ context, baseURL }) => {
  path = `vim-clipboard-${Date.now()}.txt`;
  const made = await fetch(fileUrl(), { method: "PUT", headers, body: JSON.stringify({ path, content: ORIGINAL }) });
  expect(made.ok).toBe(true);
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);
});

test.afterEach(async ({ page }) => {
  await page.close();
  // The collab service saves 2 s after the last edit, and would bring the file back.
  await new Promise((done) => setTimeout(done, 3_000));
  await fetch(`${fileUrl()}?path=${encodeURIComponent(path)}`, { method: "DELETE", headers: { cookie: headers.cookie, origin: API } });
});

const content = (page: Page) => page.locator(".cm-content");
const lines = (page: Page) => content(page).locator(".cm-line").allTextContents();
const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

/** Opens the file, with the cursor on its first character in normal mode. */
async function open(page: Page) {
  await page.goto(place.href);
  await page.locator('button[aria-label="Files"][data-slot="tooltip-trigger"]').click();
  await page.getByRole("button", { name: path }).first().click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true", { timeout: 60_000 });
  await expect(page.getByTitle(/Shared live with everyone/)).toBeVisible({ timeout: 60_000 });
  await content(page).click();
  await page.keyboard.press("Escape");
  await page.keyboard.type("gg0");
}

/** Copied by something other than the editor, which has lost the focus meanwhile. */
async function copyElsewhere(page: Page, text: string) {
  await page.evaluate(async (value) => {
    (document.activeElement as HTMLElement).blur();
    await navigator.clipboard.writeText(value);
  }, text);
  await content(page).focus();
}

test.describe("with clipboard access", () => {
  test.beforeEach(async ({ context, page }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await open(page);
  });

  test("yank, delete and change reach the clipboard; named registers do not", async ({ page }) => {
    await page.keyboard.type("yy");
    await expect.poll(() => clipboard(page)).toBe("one\n");
    await page.keyboard.type("x");
    await expect.poll(() => clipboard(page)).toBe("o");
    await page.keyboard.type("jdd");
    await expect.poll(() => clipboard(page)).toBe("two\n");
    await page.keyboard.type("vly");
    await expect.poll(() => clipboard(page)).toBe("th");
    await page.keyboard.type('"ayy"_dd');
    await expect.poll(() => lines(page)).toEqual(["ne", ""]);
    expect(await clipboard(page)).toBe("th");
    await page.keyboard.type('gg"ap');
    await expect.poll(() => lines(page)).toEqual(["ne", "three", ""]);
  });

  test("p and P paste, with counts, `.` and whole lines", async ({ page }) => {
    await page.keyboard.type("yyp");
    await expect.poll(() => lines(page)).toEqual(["one", "one", "two", "three", ""]);
    await copyElsewhere(page, "X");
    await page.keyboard.type("0P");
    await expect.poll(() => lines(page)).toEqual(["one", "Xone", "two", "three", ""]);
    await page.keyboard.type("j03p");
    await expect.poll(() => lines(page)).toEqual(["one", "Xone", "tXXXwo", "three", ""]);
    await page.keyboard.type("j0.");
    await expect.poll(() => lines(page)).toEqual(["one", "Xone", "tXXXwo", "tXXXhree", ""]);
    await copyElsewhere(page, "whole\r\n");
    await page.keyboard.type("ggp");
    await expect.poll(() => lines(page)).toEqual(["one", "whole", "Xone", "tXXXwo", "tXXXhree", ""]);
    // Its own line, still a line once it has been away.
    await page.keyboard.type("Gddggyy");
    await copyElsewhere(page, "one\n");
    await page.keyboard.type("P");
    await expect.poll(async () => (await lines(page)).slice(0, 3)).toEqual(["one", "one", "whole"]);
  });

  test("pasting over a selection keeps what was pasted", async ({ page }) => {
    await copyElsewhere(page, "NEW");
    await page.keyboard.type("viwp");
    await expect.poll(() => lines(page)).toEqual(["NEW", "two", "three", ""]);
    await page.keyboard.type("j0viwp");
    await expect.poll(() => lines(page)).toEqual(["NEW", "NEW", "three", ""]);
    expect(await clipboard(page)).toBe("NEW");
  });

  test("Ctrl+V pastes in insert mode and selects a block in normal mode", async ({ page }) => {
    await copyElsewhere(page, "in ");
    await page.keyboard.type("i");
    await page.keyboard.press("Control+v");
    await expect.poll(() => lines(page)).toEqual(["in one", "two", "three", ""]);
    await page.keyboard.press("Escape");
    await page.keyboard.type("gg0");
    await page.keyboard.press("Control+v");
    await page.keyboard.type("jy");
    await expect.poll(() => clipboard(page)).toBe("i\nt");
    await page.keyboard.type("P");
    await expect.poll(() => lines(page)).toEqual(["iin one", "ttwo", "three", ""]);
  });
});

test("on plain HTTP, copying keeps the focus and p pastes vim's own text", async ({ page }) => {
  // There the API does not exist at all.
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, "clipboard", { value: undefined }));
  await open(page);
  await page.keyboard.type("yyp");
  await expect.poll(() => lines(page)).toEqual(["one", "one", "two", "three", ""]);
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await content(page).focus();
  await page.keyboard.type("Gp");
  await expect.poll(() => lines(page)).toEqual(["one", "one", "two", "three", "", "one"]);
  await page.keyboard.type("ggcwhi");
  await expect.poll(() => lines(page)).toEqual(["hi", "one", "two", "three", "", "one"]);
});
