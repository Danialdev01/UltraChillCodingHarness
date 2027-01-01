import { expect, test, type Page } from "@playwright/test";

/**
 * How a chat opens, whichever way a person gets to it. The chat's code may
 * arrive after the shell's, so each way in is walked: a link opened cold, a
 * click from another page before and after the page has settled, a return to
 * a chat that was kept, and the browser's back and forward.
 *
 * Runs against any server with a session and a project page (`perf.spec.ts`
 * says how to point it at one); E2E_CHAT and E2E_CHAT_B name two chats
 * (`/<workspace>/p/<project>/<session>`), else the first two found are used.
 */

const API = process.env.E2E_API ?? "http://127.0.0.1:3001";
const COOKIE = process.env.E2E_SESSION ?? "dev";

async function api(path: string): Promise<any> {
  const response = await fetch(`${API}${path}`, { headers: { cookie: `ucch_session=${COOKIE}` } });
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return response.json();
}

let workspace = "";
let chats: string[] = [];

test.beforeAll(async () => {
  if (process.env.E2E_CHAT && process.env.E2E_CHAT_B) {
    chats = [process.env.E2E_CHAT, process.env.E2E_CHAT_B];
  } else {
    const { workspaces } = await api("/api/workspaces");
    for (const ws of workspaces.filter((w: any) => w.kind === "project" && !w.archived)) {
      const { projects } = await api(`/api/workspaces/${ws.id}/projects`);
      for (const project of projects.slice(0, 8)) {
        const { threads } = await api(`/api/projects/${project.hash}/threads`);
        if (threads.length >= 2) chats = threads.slice(0, 2).map((t: any) => `/${ws.hash}/p/${project.hash}/${t.hash}`);
        if (chats.length) break;
      }
      if (chats.length) break;
    }
  }
  if (chats.length < 2) throw new Error("needs a project with two chats");
  workspace = `/${chats[0]!.split("/")[1]}`;
});

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);
});

const composer = (page: Page) =>
  page.locator('[data-session-stage="active"] textarea:visible, [data-session-stage="active"] [contenteditable="true"]:visible').first();
const push = (page: Page, href: string) => page.evaluate((to) => (window as any).next.router.push(to), href);

/** The chat at `href` is on screen, whole: its address, its composer, and no skeleton. */
async function chatIsOpen(page: Page, href: string) {
  await expect(page).toHaveURL(new RegExp(`${href}$`));
  await expect(composer(page)).toBeVisible({ timeout: 30_000 });
  // The chat's own: a meter inside a button may wait on an account the server has not got.
  await expect(page.locator('[data-session-stage="active"] [data-slot="skeleton"]:visible:not(button *)')).toHaveCount(0, { timeout: 30_000 });
}

test("a chat's link opens the chat", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(chats[0]!);
  await chatIsOpen(page, chats[0]!);
  expect(errors).toEqual([]);
});

test("a click opens a chat at once, before the page has settled and after", async ({ page }) => {
  for (const settle of [0, 5_000]) {
    await page.goto(workspace);
    await page.waitForFunction(() => Boolean((window as any).next?.router));
    await expect(page.locator("main:visible").first()).toBeVisible();
    await page.waitForTimeout(settle);
    await push(page, chats[0]!);
    await chatIsOpen(page, chats[0]!);
  }
});

test("a chat left for another page comes back as it was, by link and by back and forward", async ({ page }) => {
  await page.goto(chats[0]!);
  await chatIsOpen(page, chats[0]!);
  await composer(page).click();
  await page.keyboard.type("half a thought");
  const mark = await composer(page).evaluateHandle((node) => node);

  await push(page, "/setting/account");
  await expect(page).toHaveURL(/\/setting\/account$/);
  await expect(composer(page)).toHaveCount(0);

  await page.goBack();
  await chatIsOpen(page, chats[0]!);
  // Kept, not drawn again: the same element, with the words still in it.
  expect(await composer(page).evaluate((node, before) => node === before, mark)).toBe(true);
  expect(await composer(page).evaluate((node) => (node as HTMLTextAreaElement).value ?? node.textContent)).toContain("half a thought");

  await push(page, chats[1]!);
  await chatIsOpen(page, chats[1]!);
  await page.goBack();
  await chatIsOpen(page, chats[0]!);
  await page.goForward();
  await chatIsOpen(page, chats[1]!);
});
