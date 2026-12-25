import { expect, test, type Page } from "@playwright/test";

import { API, COOKIE, newThread } from "./omp-thread";

/**
 * A project session on a phone: the commands behind one button, the Git
 * view's list and diff taking turns, and the terminal's key row.
 *
 *   pnpm --filter @ucch/web e2e mobile-workspace
 *
 * It opens a new session in the first project it can see, writes one file
 * into its tree through the terminal, and removes the file again. No agent turn runs. The session is removed after.
 */
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const FILE = "mobile-spec.txt";

test("the header, Git view and terminal fit a phone", async ({ page, context, baseURL }) => {
  const { href, projectHash } = await newThread(new URL(baseURL!).origin, "mobile spec");
  try {
    await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);

    // `next dev` floats its own badge over the bottom corner, on the Ctrl key.
    await page.addInitScript(() => {
      document.addEventListener("DOMContentLoaded", () => {
        const style = document.createElement("style");
        style.textContent = "nextjs-portal { display: none }";
        document.head.append(style);
      });
    });

    // Commands: one button, whose menu can add or manage them.
    await page.goto(href);
    const commands = page.getByRole("button", { name: /^Commands/ });
    await commands.tap();
    await expect(page.getByRole("menuitem", { name: /Add a command|Manage commands/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add a command" })).toBeHidden();
    await page.keyboard.press("Escape");
    await fits(page);

    // Terminal: the key row, and Ctrl held for one character.
    await page.goto(`${href}?view=terminal`);
    const keys = page.getByRole("toolbar", { name: "Terminal keys" });
    await expect(keys).toBeVisible({ timeout: 60_000 });
    const screen = page.locator(".xterm-rows");
    await expect(screen).not.toHaveText(/^\s*$/, { timeout: 30_000 });
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.type(`echo hello > ${FILE}; echo wrote-$((40+2))\n`);
    await expect(screen).toContainText("wrote-42");
    await page.keyboard.type("sleep 100\n");
    const ctrl = keys.getByRole("button", { name: /^Control, / });
    await ctrl.tap();
    await expect(ctrl).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.type("c");
    await expect(ctrl).toHaveAttribute("aria-pressed", "false");
    await page.keyboard.type("echo back-$((40+3))\n");
    await expect(screen).toContainText("back-43");
    await keys.getByRole("button", { name: "Up", exact: true }).tap();
    await keys.getByRole("button", { name: "Control C" }).tap();
    await fits(page);

    // Git: the list, then the diff, then the list with the draft still in it.
    await page.goto(`${href}?view=git`);
    const view = page.locator("[data-slot=git-view]");
    await expect(view).toBeVisible({ timeout: 30_000 });
    const summary = view.getByLabel("Commit summary");
    await summary.fill("a draft");
    await fits(page);
    await view.getByRole("button", { name: FILE, exact: true }).tap();
    await expect(summary).toBeHidden();
    await expect(view.locator("table")).toContainText("hello");
    await fits(page);
    await view.getByRole("button", { name: "Back to Changes" }).tap();
    await expect(summary).toHaveValue("a draft");
    await expect(view.locator("table")).toBeHidden();

    await view.getByRole("button", { name: "More Git actions" }).tap();
    await expect(page.getByRole("menuitem", { name: /Review changes/ })).toBeVisible();
    await page.getByRole("menuitem", { name: /Merge a branch/ }).tap();
    await expect(page.getByRole("dialog", { name: "Merge a branch" })).toBeVisible();
    await page.keyboard.press("Escape");

    // A commit, one of its files, and back a step at a time.
    await view.getByRole("tab", { name: "History" }).tap();
    await view.getByRole("tabpanel").getByRole("listitem").first().getByRole("button").tap();
    const commit = view.locator("[data-slot=commit-pane]");
    await expect(commit).toBeVisible();
    await commit.getByRole("listitem").first().getByRole("button").tap();
    await expect(commit).toBeHidden();
    await view.getByRole("button", { name: "Back to Commit" }).tap();
    await expect(commit).toBeVisible();
    await view.getByRole("button", { name: "Back to History" }).tap();
    await expect(view.getByRole("tab", { name: "History" })).toBeVisible();
  } finally {
    // The tree may be the project's own, so the file goes before the session does.
    await page.goto(`${href}?view=terminal`).catch(() => {});
    await page.locator(".xterm-helper-textarea").focus({ timeout: 30_000 }).catch(() => {});
    await page.keyboard.press("Control+c").catch(() => {});
    await page.keyboard.type(`git rm -qf --cached ${FILE}; rm -f ${FILE}; echo gone-$((40+4))\n`).catch(() => {});
    await expect(page.locator(".xterm-rows")).toContainText("gone-44").catch(() => {});
    await page.getByRole("button", { name: /^Close Terminal/ }).first().tap({ timeout: 5_000 }).catch(() => {});
    await fetch(`${API}/api/projects/${projectHash}/sessions/${href.split("/").at(-1)}?discard=1`, {
      method: "DELETE",
      headers: { cookie: `ucch_session=${COOKIE}` },
    });
  }
});

/** Nothing pushes the page wider than the screen. */
async function fits(page: Page) {
  const { scroll, client } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(scroll).toBeLessThanOrEqual(client);
}
