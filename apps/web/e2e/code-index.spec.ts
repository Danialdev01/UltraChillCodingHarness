import { expect, test } from "@playwright/test";

import { api, COOKIE } from "./omp-thread";

/**
 * The code index (plan7 §7): Workspace Settings → Harness subscription
 * shows its switches and each project's index, and Settings → Admin →
 * Usage & resources its admin card. Read-only: nothing is switched or
 * reindexed, and no agent turn runs. Works whether or not the server has
 * the codebase-memory-mcp binary: without it both say it is unavailable.
 *
 *   pnpm --filter @ucch/web e2e code-index
 */
test("the workspace's code index and its admin card", async ({ page, context, baseURL }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);
  const { workspaces } = await api("/api/workspaces");
  const ws = workspaces.find((w: { archived: boolean; kind?: string }) => !w.archived && w.kind !== "session") ?? workspaces[0];
  const status = await api(`/api/workspaces/${ws.id}/code-index`);
  expect(Array.isArray(status.projects)).toBe(true);

  await page.goto(`/${ws.hash}/workspace-settings/harness`);
  await expect(page.getByRole("heading", { name: "Code index" })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("switch", { name: "Index this workspace's code" })).toBeVisible();
  if (!status.available) {
    await expect(page.getByText(/The code index is unavailable on this server/)).toBeVisible();
  } else if (status.projects.length > 0) {
    await expect(page.getByTestId("code-index-project").first()).toBeVisible();
    await expect(page.getByRole("button", { name: `Reindex ${status.projects[0].name}` })).toBeVisible();
  }

  await page.goto(`/setting/usage`);
  const card = page.locator("section#code-index");
  await expect(card.getByRole("heading", { name: "Code index" })).toBeVisible({ timeout: 60_000 });
  await expect(card.getByText("Binary")).toBeVisible();
  await expect(card.getByRole("spinbutton", { name: "Memory per index" })).toBeVisible();
  expect(errors).toEqual([]);
});
