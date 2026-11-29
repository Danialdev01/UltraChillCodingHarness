import { expect, test } from "@playwright/test";

/**
 * Settings → Admin: Usage lives there, with the server's CPU and memory
 * meters under the workspace's usage. Under DEV_AUTH_BYPASS the dev user
 * owns a workspace, so (with SERVER_ADMIN_EMAILS unset) is an admin.
 * Read-only: nothing is saved.
 */
const COOKIE = process.env.E2E_SESSION ?? "dev";

test("an admin sees Usage under Admin, with the server's resources on it", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "ucch_session", value: COOKIE, url: baseURL! }]);
  await page.goto("/setting/account");

  const nav = page.getByRole("navigation").or(page.locator("[data-sidebar=sidebar]")).first();
  await expect(nav.getByText("Admin", { exact: true })).toBeVisible();
  await nav.getByRole("link", { name: "Usage" }).click();
  await expect(page).toHaveURL(/\/setting\/usage$/);

  await expect(page.getByText("Server usage now")).toBeVisible();
  await expect(page.getByText("CPU and memory limits")).toBeVisible();
  await expect(page.getByTestId("paused-count")).toBeVisible();
});
