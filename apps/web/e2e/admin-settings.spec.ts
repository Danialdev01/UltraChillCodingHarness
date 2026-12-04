import { expect, test, type Page } from "@playwright/test";

/**
 * Admin → Usage & resources. Under DEV_AUTH_BYPASS the dev user
 * owns a workspace, so (with SERVER_ADMIN_EMAILS unset) is an admin.
 * Read-only: nothing is saved. `E2E_SHOTS` names a folder for screenshots.
 */
const COOKIE = process.env.E2E_SESSION ?? "dev";
const SHOTS = process.env.E2E_SHOTS;

/** Screenshots down the page's own scroll pane, which is not the document. */
async function shots(page: Page, name: string) {
  if (!SHOTS) return;
  const pane = page.locator("h1", { hasText: "Usage & resources" });
  const height = await pane.evaluate((el) => {
    let node: HTMLElement | null = el as HTMLElement;
    while (node && !(node.scrollHeight > node.clientHeight + 4 && getComputedStyle(node).overflowY !== "visible")) node = node.parentElement;
    node?.setAttribute("data-shot-pane", "");
    return node ? node.scrollHeight / node.clientHeight : 1;
  });
  for (let i = 0; i < Math.ceil(height); i++) {
    await page.evaluate((n) => {
      const el = document.querySelector("[data-shot-pane]");
      if (el) el.scrollTop = n * el.clientHeight;
    }, i);
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${SHOTS}/${name}-${i}.png` });
  }
}

async function open(page: Page, baseURL: string, path: string) {
  await page.context().addCookies([{ name: "ucch_session", value: COOKIE, url: baseURL }]);
  await page.goto(path);
}

test("an admin reaches Admin from the profile menu, in a sidebar of its own", async ({ page, baseURL }) => {
  await open(page, baseURL!, "/setting/account");
  const nav = page.locator("[data-sidebar=sidebar]").first();
  // Not in the account's own Settings any more.
  await expect(nav.getByRole("link", { name: "Account" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Usage" })).toHaveCount(0);
  await page.getByRole("button", { name: "Open account menu" }).click();
  await page.getByRole("menuitem", { name: "Admin settings" }).click();
  // The first visit compiles the route under `next dev`.
  await expect(page).toHaveURL(/\/admin\/usage$/, { timeout: 60_000 });
  await expect(nav.getByRole("link", { name: "Users" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "API keys" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "Usage & resources" })).toBeVisible();
});

test("the page fills from real data, and the range lives in the URL", async ({ page, baseURL }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, baseURL!, "/admin/usage");

  // KPI strip, cost and health cards from the report.
  await expect(page.getByRole("button", { name: /^Spend/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Cost by model" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Agent health" })).toBeVisible();
  await expect(page.getByText("Success rate")).toBeVisible();
  // Live server cards.
  await expect(page.getByRole("heading", { name: "Server usage" })).toBeVisible();
  await expect(page.getByRole("meter", { name: "CPU in use" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Top consumers right now" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Limits & guardrails" })).toBeVisible();
  await page.waitForTimeout(1500);
  await shots(page, "usage-1440");

  const report = page.waitForResponse((r) => r.url().includes("usage-report") && r.url().includes("range=7d"));
  await page.getByRole("tab", { name: "7 days" }).click();
  await expect(page).toHaveURL(/range=7d/);
  expect((await report).ok()).toBe(true);
  await expect(page.getByRole("tab", { name: "7 days" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: "Spend per day, by model" })).toBeVisible();

  await page.getByRole("tab", { name: "Today" }).click();
  await expect(page.getByRole("heading", { name: "Spend per hour, by model" })).toBeVisible();

  // Survives a reload.
  await page.reload();
  await expect(page.getByRole("tab", { name: "Today" })).toHaveAttribute("aria-selected", "true");
  expect(errors).toEqual([]);
});

test("no horizontal page scroll at phone width", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, baseURL!, "/admin/usage");
  await expect(page.getByRole("heading", { name: "Limits & guardrails" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Cost by model" })).toBeVisible();
  await page.waitForTimeout(1500);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await shots(page, "usage-390");
});
