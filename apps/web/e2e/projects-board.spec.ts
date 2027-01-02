import { expect, test } from "@playwright/test";

import { API, COOKIE } from "./omp-thread";
import { scratchProject, type ScratchProject } from "./scratch-project";

/**
 * The Projects page: a card edited, dragged to another stage and moved by its
 * menu, in both views, and still there after a reload.
 *
 *   E2E_BASE_URL=http://localhost:4001 E2E_API=http://localhost:4001 E2E_WORKSPACES=<WORKSPACE_ROOT> \
 *     pnpm --filter @ucch/web e2e projects-board.spec
 */

const SHOTS = process.env.SHOTS;
let project: ScratchProject;

test.beforeAll(async ({ baseURL }) => {
  project = await scratchProject(new URL(baseURL ?? API).origin);
});
test.afterAll(() => project?.remove());

test("a project moves through its stages", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);
  await page.setViewportSize({ width: 1500, height: 860 });
  await page.goto(`/${project.workspaceHash}`);
  // Right below Tasks in the icon column.
  const rail = page.getByRole("navigation", { name: "Sections" });
  const names = await rail.getByRole("link").allInnerTexts();
  expect(names.findIndex((name) => name.includes("Projects"))).toBe(names.findIndex((name) => name.includes("Tasks")) + 1);
  await rail.getByRole("link", { name: "Projects" }).click();

  const column = (name: string) => page.getByRole("region", { name, exact: true });
  const card = (stage: string) => column(stage).getByRole("article", { name: project.name });
  await expect(card("Ongoing")).toBeVisible({ timeout: 90_000 });

  await card("Ongoing").getByRole("button", { name: `Options for ${project.name}` }).click();
  await page.getByRole("menuitem", { name: "Edit details" }).click();
  await page.getByLabel("Type", { exact: true }).fill("Acme Sdn Bhd");
  await page.getByLabel("Description").fill("Generates videos");
  await page.getByLabel("Current goal").fill("Publish 10 videos");
  await page.getByLabel("Link name").fill("Site");
  await page.getByLabel("Link", { exact: true }).fill("javascript:alert(1)");
  await expect(page.getByRole("alert").filter({ hasText: "http://" })).toBeVisible();
  await page.getByLabel("Link", { exact: true }).fill("example.com");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(card("Ongoing").getByText("Publish 10 videos")).toBeVisible();
  await expect(card("Ongoing").getByRole("link", { name: "Site" })).toHaveAttribute("href", "https://example.com");

  await card("Ongoing").dragTo(column("Production"));
  await expect(card("Production")).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/projects-board.png` });
  await page.reload();
  await expect(card("Production")).toBeVisible({ timeout: 30_000 });

  await page.getByRole("tab", { name: "List view" }).click();
  const row = column("Production").getByRole("listitem").filter({ hasText: project.name });
  await expect(row.getByText("Acme Sdn Bhd")).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/projects-list.png` });
  await row.getByRole("button", { name: `Options for ${project.name}` }).click();
  await page.getByRole("menuitem", { name: "Move to stage" }).hover();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await expect(column("Archive").getByText(project.name)).toBeVisible();

  await page.getByRole("searchbox", { name: "Search projects" }).fill("no such project");
  await expect(page.getByText("0 projects")).toBeVisible();
});
