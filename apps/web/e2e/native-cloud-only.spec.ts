import { expect, test } from "@playwright/test";
import { api, COOKIE } from "./omp-thread";

test("desktop dashboard filters and opens local projects through the shell", async ({ page, context, baseURL }) => {
  const { workspaces } = await api("/api/workspaces");
  const workspace = workspaces.find((item: { kind: string; archived: boolean }) => item.kind === "project" && !item.archived);
  expect(workspace).toBeTruthy();
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);
  await page.addInitScript(() => {
    Object.assign(window, {
      ucchDesktop: {
        side: "cloud",
        peers: async () => ({
          side: "local", unavailable: null,
          projects: [{ hash: "testpeer", name: "Desktop fixture", stack: "node", sessions: [] }],
        }),
        openPeer: async ({ project }: { project: string }) => { document.body.dataset.peer = project; },
        createPeerProject: async () => { document.body.dataset.peer = "create"; },
      },
    });
  });
  await page.goto(`/${workspace.hash}?newProject=1`);
  await page.getByRole("dialog").getByRole("button", { name: "This device" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-peer", "create");
  const filters = page.getByRole("group", { name: "Project location" });
  const row = page.getByRole("table").getByRole("button", { name: "Desktop fixture" });
  await filters.getByRole("button", { name: "Cloud" }).click();
  await expect(row).toHaveCount(0);
  await filters.getByRole("button", { name: "Local" }).click();
  await expect(row).toBeVisible();
  await page.getByRole("searchbox", { name: "Search projects" }).fill("missing");
  await expect(row).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Search projects" }).fill("fixture");
  await row.click();
  await expect(page.locator("body")).toHaveAttribute("data-peer", "testpeer");
});
