import { expect, test } from "@playwright/test";

import { API, COOKIE } from "./omp-thread";
import { scratchProject, type ScratchProject } from "./scratch-project";

/**
 * The documentation beside a session: opened by the top bar's book button, in
 * the file tree's column; on a phone, over the page.
 *
 *   E2E_BASE_URL=http://localhost:4001 E2E_API=http://localhost:4001 E2E_WORKSPACES=<WORKSPACE_ROOT> \
 *     pnpm --filter @ucch/web e2e docs-sidebar.spec
 */

const SHOTS = process.env.SHOTS;
let project: ScratchProject;
let href: string;

test.beforeAll(async ({ baseURL }) => {
  project = await scratchProject(new URL(baseURL ?? API).origin);
  ({ href } = await project.session("Docs"));
});
test.afterAll(() => project?.remove());
test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);
});

test("the book button opens the documentation where the file tree opens", async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 860 });
  await page.goto(href);
  const bar = page.locator("header").first();
  const column = page.locator('[data-slot="right-sidebar"]');
  const files = bar.getByRole("button", { name: "Files", exact: true });
  await expect(files).toBeEnabled({ timeout: 90_000 });

  await files.click();
  await expect(column).toHaveAttribute("data-panel", "files");
  await expect(column.locator('[data-sidebar="menu-button"]').first()).toBeVisible({ timeout: 30_000 });
  const width = (await column.boundingBox())!.width;
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/files.png` });

  // One column: the documentation takes the tree's place.
  await bar.getByRole("button", { name: "Documentation", exact: true }).click();
  await expect(column).toHaveAttribute("data-panel", "docs");
  await expect(files).toHaveAttribute("aria-pressed", "false");
  const home = column.getByRole("button", { name: "Home" });
  await expect(home).toBeVisible({ timeout: 30_000 });
  expect((await column.boundingBox())!.width).toBe(width);
  await expect(page.getByRole("complementary", { name: "Session details" }).getByText("Documentation")).toHaveCount(0);

  // A page, and one under it, opened where the chat was with the list still there.
  await expect(column.getByText("No pages yet besides Home.")).toBeVisible();
  const addPage = column.getByRole("button", { name: "Add page" });
  await expect(addPage).toHaveCSS("opacity", "0");
  await column.getByRole("heading", { name: "Pages" }).hover();
  await expect(addPage).toHaveCSS("opacity", "1");
  await addPage.click();
  const pageRow = column.getByRole("link", { name: "Untitled" });
  await expect(pageRow).toHaveAttribute("aria-current", "page");
  await pageRow.hover();
  await column.getByRole("button", { name: "Page actions" }).click();
  await page.getByRole("menuitem", { name: "Add sub-page" }).click();
  await expect(pageRow).toHaveCount(2);
  await expect(pageRow.nth(1)).toHaveAttribute("aria-current", "page");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/docs.png` });
  await column.getByRole("button", { name: "Collapse" }).click();
  await expect(pageRow).toHaveCount(1);

  // No diagram until one is added; one nothing was drawn in goes again.
  await expect(column.getByText("No diagrams yet.")).toBeVisible();
  await column.getByRole("heading", { name: "Diagrams" }).hover();
  await column.getByRole("button", { name: "Add diagram" }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["Database", "Architecture", "System Flow", "User Flow"]);
  await page.getByRole("menuitem", { name: "Architecture" }).click();
  await expect(column.getByRole("button", { name: "Architecture" })).toHaveAttribute("aria-current", "page");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/diagram.png` });
  await project.file(null, ".agent/diagrams/database.mmd", "erDiagram\n  users ||--o{ posts : writes\n");
  await expect(column.getByRole("button", { name: "Database" })).toBeVisible();

  await expect(column.getByRole("heading", { name: "Environment" })).toHaveCount(0);
  await column.getByRole("button", { name: "Environment variables" }).click();
  await expect(column.getByRole("button", { name: "Architecture" })).toHaveCount(0);
  await expect(column.getByRole("button", { name: "Database" })).toBeVisible();
  await expect(column.getByRole("button", { name: "Environment variables" })).toHaveAttribute("aria-current", "page");

  // Back in the chat the list stays, until the button puts it away.
  await bar.getByRole("tab", { name: "Chat" }).click();
  await expect(column).toHaveAttribute("data-state", "open");
  await bar.getByRole("button", { name: "Hide documentation" }).click();
  await expect(column).toHaveAttribute("data-state", "closed");
});

test("on a phone the documentation covers the page until a page is picked", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(href);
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
