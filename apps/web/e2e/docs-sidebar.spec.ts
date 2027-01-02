import { expect, test } from "@playwright/test";

import { API, COOKIE } from "./omp-thread";
import { scratchProject, type ScratchProject } from "./scratch-project";

/**
 * The documentation beside a session: opened by the top bar's book button, in
 * the file tree's column and with its rows; on a phone, over the page.
 *
 *   E2E_BASE_URL=http://localhost:4001 E2E_API=http://localhost:4001 E2E_WORKSPACES=<WORKSPACE_ROOT> \
 *     pnpm --filter @ucch/web e2e docs-sidebar.spec
 */

const SHOTS = process.env.SHOTS;
let project: ScratchProject;

test.beforeAll(async ({ baseURL }) => {
  project = await scratchProject(new URL(baseURL ?? API).origin);
});
test.afterAll(() => project?.remove());
test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);
});

test("the book button opens the documentation where the file tree opens", async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 860 });
  await page.goto(`/${project.workspaceHash}/p/${project.hash}`);
  const bar = page.getByRole("banner");
  const column = page.locator('[data-slot="right-sidebar"]');
  const files = bar.getByRole("button", { name: "Files", exact: true });
  await expect(files).toBeEnabled({ timeout: 90_000 });

  await files.click();
  await expect(column).toHaveAttribute("data-panel", "files");
  const row = column.locator('[data-sidebar="menu-button"]').first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  const tree = { column: (await column.boundingBox())!.width, row: (await row.boundingBox())!.height };
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/files.png` });

  // One column: the documentation takes the tree's place.
  await bar.getByRole("button", { name: "Documentation", exact: true }).click();
  await expect(column).toHaveAttribute("data-panel", "docs");
  await expect(files).toHaveAttribute("aria-pressed", "false");
  const home = column.getByRole("button", { name: "Home" });
  await expect(home).toBeVisible({ timeout: 30_000 });
  expect((await column.boundingBox())!.width).toBe(tree.column);
  expect((await home.boundingBox())!.height).toBe(tree.row);
  await expect(page.getByRole("complementary", { name: "Session details" }).getByText("Documentation")).toHaveCount(0);

  // A page, and one under it, opened where the chat was with the list still there.
  await column.getByRole("button", { name: "New page" }).click();
  const pageRow = column.getByRole("link", { name: "Untitled" });
  await expect(pageRow).toHaveAttribute("aria-current", "page");
  await pageRow.hover();
  await column.getByRole("button", { name: "Untitled actions" }).click();
  await page.getByRole("menuitem", { name: "Add sub-page" }).click();
  await expect(pageRow).toHaveCount(2);
  await expect(pageRow.nth(1)).toHaveAttribute("aria-current", "page");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/docs.png` });
  await column.getByRole("button", { name: "Collapse Untitled" }).click();
  await expect(pageRow).toHaveCount(1);

  await column.getByRole("button", { name: "Environment variables" }).click();
  await expect(column.getByRole("button", { name: "Environment variables" })).toHaveAttribute("aria-current", "page");

  // Back in the chat the list stays, until the button puts it away.
  await bar.getByRole("tab", { name: "Chat" }).click();
  await expect(column).toHaveAttribute("data-state", "open");
  await bar.getByRole("button", { name: "Hide documentation" }).click();
  await expect(column).toHaveAttribute("data-state", "closed");
});

test("on a phone the documentation covers the page until a page is picked", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`/${project.workspaceHash}/p/${project.hash}`);
  const picker = page.getByRole("combobox", { name: /^Project view/ });
  await expect(picker).toBeVisible({ timeout: 90_000 });
  await picker.click();
  await page.getByRole("option", { name: "Documentation" }).click();
  await page.getByRole("button", { name: "Show pages" }).click();
  const column = page.locator('[data-slot="right-sidebar"]');
  await expect(column.getByRole("button", { name: "Home" })).toBeVisible();
  expect((await column.boundingBox())!.width).toBe(390);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/docs-phone.png` });
  await column.getByRole("button", { name: "Home" }).click();
  await expect(column).toHaveAttribute("data-state", "closed");
  await expect(page.getByRole("button", { name: "Show pages" })).toBeVisible();
});
