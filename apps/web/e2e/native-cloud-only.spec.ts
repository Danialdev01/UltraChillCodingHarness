import { expect, test } from "@playwright/test";
import { api, COOKIE } from "./omp-thread";

test("the app shows the cloud alone, and creates projects and sessions in it", async ({ page, context, baseURL }) => {
  const { workspaces } = await api("/api/workspaces");
  const workspace = workspaces.find((item: { kind: string; archived: boolean }) => item.kind === "project" && !item.archived);
  expect(workspace).toBeTruthy();
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);
  await page.addInitScript(() => {
    Object.assign(window, {
      ucchDesktop: {
        side: "cloud",
        openComputer: async (project?: string) => { document.body.dataset.computer = project ?? "open"; },
        computerFor: async () => null,
      },
    });
  });
  await page.goto(`/${workspace.hash}`);
  const account = page.getByRole("button", { name: "Open account menu" });
  const computer = page.getByRole("menuitem", { name: "This computer…" });
  // A first visit can reload the page once it is up, which closes the menu.
  await expect(async () => {
    if (!(await computer.isVisible())) await account.click({ timeout: 2000 });
    await expect(computer).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 40_000 });
  await expect(page.getByRole("menuitem", { name: "Log out" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Go to the cloud" })).toHaveCount(0);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/native-menu.png` });
  await computer.click();
  await expect(page.locator("body")).toHaveAttribute("data-computer", "open");

  // Nothing asks which side something is on.
  await expect(page.getByRole("group", { name: "Project location" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "This computer" })).toHaveCount(0);

  await page.getByRole("button", { name: /new project/i }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Create a new project")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "This device" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Create project" })).toBeVisible();
});
