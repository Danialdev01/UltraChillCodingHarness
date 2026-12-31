import { expect, test, type Page } from "@playwright/test";
import { api, COOKIE } from "./omp-thread";

/** The laptop this account has in these tests; the shell is stood in for by a bridge that records what it is asked. */
const NODE = "11111111-1111-4111-8111-111111111111";

async function open(page: Page, baseURL: string, native: boolean): Promise<string> {
  const { workspaces } = await api("/api/workspaces");
  const workspace = workspaces.find((item: { kind: string; archived: boolean }) => item.kind === "project" && !item.archived);
  expect(workspace).toBeTruthy();
  await page.context().addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL).hostname, path: "/" }]);
  if (native) await page.addInitScript(bridge, NODE);
  await page.goto(`/${workspace.hash}`);
  return workspace.hash;
}

function bridge(nodeId: string) {
  let tell = (_status: unknown) => {};
  Object.assign(window, {
    ucchDesktop: {
      side: "cloud",
      openComputer: async () => {},
      computerFor: async () => null,
      placeDevice: async (area: unknown) => { document.documentElement.dataset.area = JSON.stringify(area); },
      server: { host: async () => "ucch.example.com", change: async () => { document.documentElement.dataset.change = "asked"; } },
      updates: {
        status: async () => ({ state: "idle" }),
        check: async () => tell({ state: "installing", building: true }),
        restart: async () => {},
        onStatus: (listener: typeof tell) => { tell = listener; return () => {}; },
      },
      projects: {
        device: async () => ({ nodeId, name: "thinkpad", problem: null, folder: "UCCH" }),
        chooseFolder: async () => ({ id: "picked", name: "notes-app", git: false }),
        create: async (input: unknown) => {
          document.documentElement.dataset.created = JSON.stringify(input);
          // The person said no in the system dialog.
          return null;
        },
        connect: async () => null,
      },
    },
  });
}

async function newProject(page: Page) {
  const dialog = page.getByRole("dialog");
  // A first visit can reload the page once it is up, which closes the dialog.
  await expect(async () => {
    if (!(await dialog.isVisible())) await page.getByRole("button", { name: /new project/i }).first().click({ timeout: 2000 });
    await expect(dialog.getByText("Create a new project")).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 60_000 });
  return dialog;
}

const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};

test("the app makes a project on this computer in the same dialog as a cloud one", async ({ page, baseURL }) => {
  await open(page, baseURL!, true);
  const dialog = await newProject(page);
  const location = dialog.getByRole("tablist", { name: "Project location" });
  const place = (name: string) => location.getByRole("tab").filter({ hasText: name });
  await expect(location).toBeVisible();
  await expect(place("Cloud")).toHaveAttribute("aria-selected", "true");
  await expect(dialog.getByText("Choose a folder…")).toHaveCount(0);
  await shot(page, "project-cloud");

  await place("This device").click();
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await expect(dialog.getByText("Enable cloud file sync")).toBeVisible();
  await dialog.getByText("Choose a folder…").click();
  await expect(dialog.getByText("notes-app")).toBeVisible();
  // It takes the folder's name.
  await expect(dialog.getByLabel("Project name")).toHaveCount(0);
  await expect(dialog.getByRole("switch", { name: "Enable cloud file sync" })).not.toBeChecked();
  await shot(page, "project-device");

  await dialog.getByRole("button", { name: "Create project" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-created", /"kind":"folder","folder":"picked"/);
  // Nothing was made, so what was filled in is still there.
  await expect(dialog.getByText("notes-app")).toBeVisible();

  await place("Cloud").click();
  await expect(dialog.getByText("Enable cloud file sync")).toHaveCount(0);
});

test("a browser is not asked where a project's files live", async ({ page, baseURL }) => {
  await open(page, baseURL!, false);
  const dialog = await newProject(page);
  await expect(dialog.getByRole("button", { name: "Create project" })).toBeVisible();
  await expect(dialog.getByText("Project location")).toHaveCount(0);
  await expect(dialog.getByText("This device")).toHaveCount(0);
});

test("This device is a page of the settings, in the app only", async ({ page, baseURL }) => {
  await open(page, baseURL!, true);
  await page.goto("/setting/this-device");
  await expect(page.getByRole("link", { name: "This device" }).first()).toBeVisible();
  // The shell draws its own page over the room this one leaves.
  await expect(page.locator("html")).toHaveAttribute("data-area", /"width":\d+/, { timeout: 60_000 });
  await shot(page, "settings-device");
});

test("signing in to the app names the lead server, and can change it", async ({ page }) => {
  await page.addInitScript(bridge, NODE);
  await page.goto("/login");
  await expect(page.getByText("Lead server:")).toBeVisible({ timeout: 60_000 });
  await shot(page, "login");
  await expect(async () => {
    await page.getByRole("button", { name: "Change", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-change", "asked", { timeout: 1000 });
  }).toPass();
});

test("every project in the sidebar says whether its machine is online", async ({ page, baseURL }) => {
  await open(page, baseURL!, false);
  await expect(page.getByTestId("place").first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("place").first().locator("[data-online]")).toBeAttached({ timeout: 30_000 });
});

for (const native of [true, false]) {
  test(`a computer that is too old says how to update it, ${native ? "with a button in the app on it" : "in a browser"}`, async ({ page, baseURL }) => {
    let old = true;
    await page.route("**/api/account/computers", (route) =>
      route.fulfill({ json: { computers: [{ id: NODE, name: "thinkpad", online: true, delegates: !old, places: !old, abilities: [], harnesses: [] }] } }),
    );
    await open(page, baseURL!, native);
    const dialog = page.getByRole("dialog");
    await expect(async () => {
      if (!(await dialog.isVisible())) await page.getByRole("button", { name: /^New session/ }).first().click({ timeout: 10_000 });
      await expect(dialog.getByRole("combobox", { name: "Where" })).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 60_000 });
    await dialog.getByRole("combobox", { name: "Where" }).click();
    await page.getByRole("option", { name: "thinkpad" }).click();
    await expect(dialog.getByText("UCCH on thinkpad is too old to run sessions from here.")).toBeVisible();
    await expect(dialog.getByText("No AI sign-in is known")).toHaveCount(0);
    await expect(dialog.getByText("First message")).toHaveCount(0);
    await shot(page, `session-old-${native ? "app" : "browser"}`);
    if (native) {
      await dialog.getByRole("button", { name: "Update UCCH" }).click();
      await expect(dialog.getByText("Building the update.")).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Update UCCH" })).toBeDisabled();
      await shot(page, "session-old-updating");
    } else {
      await expect(dialog.getByRole("button", { name: "Update UCCH" })).toHaveCount(0);
      await expect(dialog.getByText("On thinkpad, open UCCH and choose Check updates")).toBeVisible();
    }
    // Updated meanwhile: the dialog goes on without being opened again.
    old = false;
    await expect(dialog.getByText("First message")).toBeVisible({ timeout: 15_000 });
    await dialog.getByPlaceholder("What should it do?").fill("Say hello");
    await expect(dialog.getByRole("button", { name: "Start session" })).toBeEnabled();
    await shot(page, `session-new-${native ? "app" : "browser"}`);
  });
}
