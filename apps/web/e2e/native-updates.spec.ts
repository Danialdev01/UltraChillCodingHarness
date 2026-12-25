import { expect, test } from "@playwright/test";
import { api, COOKIE } from "./omp-thread";

test("the account menu checks for updates and shows their progress", async ({ page, context, baseURL }) => {
  const { workspaces } = await api("/api/workspaces");
  const workspace = workspaces.find((item: { kind: string; archived: boolean }) => item.kind === "project" && !item.archived);
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);
  await page.addInitScript(() => {
    let tell = (_status: unknown) => {};
    Object.assign(window, {
      setUpdate: (status: unknown) => tell(status),
      ucchDesktop: {
        side: "cloud",
        peers: async () => ({ side: "local", unavailable: null, projects: [] }),
        updates: {
          status: async () => ({ state: "idle" }),
          check: async () => tell({ state: "checking" }),
          restart: async () => { document.body.dataset.restarted = "yes"; },
          onStatus: (listener: typeof tell) => { tell = listener; return () => {}; },
        },
      },
    });
  });
  const shot = async (name: string) => {
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
  };
  const set = (status: unknown) => page.evaluate((next) => (window as unknown as { setUpdate(s: unknown): void }).setUpdate(next), status);
  await page.goto(`/${workspace.hash}`);
  const account = page.getByRole("button", { name: "Open account menu" });
  const item = page.getByRole("menuitem", { name: /updates?/ });
  // A first visit can reload the page once it is up, which closes the menu.
  await expect(async () => {
    if (!(await item.isVisible())) await account.click({ timeout: 2000 });
    await item.click({ timeout: 2000 });
    await expect(item).toContainText("Checking for updates…", { timeout: 2000 });
  }).toPass({ timeout: 40_000 });
  await expect(page.getByRole("menuitem", { name: "Notifications" })).toHaveCount(0);
  await set({ state: "current", version: "1.42.0" });
  await expect(item).toContainText("Up to date · 1.42.0");
  await shot("updates-current");
  await set({ state: "downloading", percent: 42 });
  await expect(page.getByRole("progressbar", { name: "Update download" })).toHaveAttribute("aria-valuenow", "42");
  await shot("updates-downloading");
  // Closed, the account bar keeps showing it.
  await page.keyboard.press("Escape");
  await expect(account).toContainText("Downloading update · 42%");
  await shot("updates-closed");
  await set({ state: "error", message: "Could not get the update. Check your connection and try again." });
  await account.click();
  await expect(item).toContainText("Check your connection");
  await shot("updates-error");
  await set({ state: "restart", version: "1.43.0" });
  await item.click();
  await expect(page.locator("body")).toHaveAttribute("data-restarted", "yes");
});
