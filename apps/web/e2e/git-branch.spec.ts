import { expect, test, type Page } from "@playwright/test";

import { API, COOKIE, api } from "./omp-thread";
import { scratchProject, type ScratchProject } from "./scratch-project";

/**
 * Branches nobody has to think about: a session's hidden branch is never
 * named, opening its changes merges them, and what will not merge has two
 * ways on. In a project made for it and removed after; no agent turn runs.
 *
 *   E2E_WORKSPACES=<the server's WORKSPACE_ROOT> pnpm --filter @ucch/web e2e git-branch
 */
let project: ScratchProject;
test.beforeEach(async ({ baseURL, context }) => {
  const url = new URL(baseURL!);
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: url.hostname, path: "/" }]);
  project = await scratchProject(url.origin);
});
test.afterEach(() => project?.remove());

async function openGit(page: Page, href: string) {
  await page.goto(href);
  await page.getByRole("tab", { name: /^Changes/ }).click();
  await expect(page.locator("[data-slot=git-view]")).toBeVisible({ timeout: 60_000 });
}

test("opening a session's changes merges them into its branch", async ({ page }) => {
  const session = await project.session("Add a page");
  await project.file(session.hash, "page.md", "new\n");
  // Someone's unfinished edit in the project's own folder stays just that.
  await project.file(null, "notes.txt", "draft\n");

  await openGit(page, session.href);
  await expect(page.getByText("Merged into main · 1 file")).toBeVisible({ timeout: 30_000 });
  expect(project.git("show", "main:page.md")).toBe("new");
  expect(project.git("log", "-1", "--format=%s", "main")).toBe("Add a page");
  expect(project.git("status", "--porcelain")).toBe("?? notes.txt");

  const menu = page.getByTestId("branch-menu");
  await expect(menu).toContainText("Current branch");
  await expect(menu).toContainText("main");
  await expect(page.getByText("Project repo")).toHaveCount(0);
  await expect(page.getByText("Publish branch")).toHaveCount(0);
  await menu.click();
  await expect(page.getByText("Default branch")).toBeVisible();
  await expect(page.getByTestId("branch-option")).toHaveCount(2);
  expect(await page.locator("body").innerText()).not.toMatch(/ucch\//);
  await page.screenshot({ path: test.info().outputPath("branch-menu.png") });

  // And a name of that kind cannot be made by hand.
  await page.getByRole("button", { name: "New branch" }).click();
  await page.getByLabel("New branch name").fill("ucch/test");
  await expect(page.getByText("UCCH keeps names like that for itself.")).toBeVisible();
  const refused = await fetch(`${API}/api/projects/${project.hash}/git/branches`, {
    method: "POST",
    headers: { cookie: `ucch_session=${COOKIE}`, origin: new URL(page.url()).origin, "content-type": "application/json" },
    body: JSON.stringify({ name: "ucch/test" }),
  });
  expect(refused.status).toBe(400);
});

test("work that will not merge is kept on a new branch", async ({ page }) => {
  const session = await project.session("Change the readme");
  await project.file(session.hash, "readme.md", "one\nSESSION\nthree\n");
  await project.file(null, "readme.md", "one\nMAIN\nthree\n");
  project.git("commit", "-qam", "Meanwhile");

  await openGit(page, session.href);
  await expect(page.getByText("This work and main changed the same lines")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Fix with AI" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("conflict.png") });
  await page.getByRole("button", { name: "Save as a new branch" }).click();
  await expect(page.getByLabel("New branch name")).toHaveValue("change-the-readme");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByTestId("branch-menu")).toContainText("change-the-readme", { timeout: 30_000 });
  expect(project.git("show", "change-the-readme:readme.md")).toBe("one\nSESSION\nthree");
  expect(project.git("show", "main:readme.md")).toBe("one\nMAIN\nthree");
});

test("settling offers the same two ways on, and nothing to merge settles at once", async ({ page, baseURL }) => {
  const clash = await project.session("Clash");
  await project.file(clash.hash, "readme.md", "one\nSESSION\nthree\n");
  const idle = await project.session("Nothing here");
  await project.file(null, "readme.md", "one\nMAIN\nthree\n");

  // The project's folder has uncommitted edits, which used to refuse this one.
  const response = await fetch(`${API}/api/projects/${project.hash}/sessions/${idle.hash}`, { method: "DELETE", headers: { cookie: `ucch_session=${COOKIE}`, origin: new URL(baseURL!).origin } });
  expect(response.status, await response.text()).toBe(200);

  await page.goto(clash.href);
  const card = page.getByRole("link", { name: /Clash/ }).first();
  await card.hover();
  await card.click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Settle/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Merge into main" }).click();
  await expect(dialog.getByText("readme.md").first()).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByRole("button", { name: "Fix with AI" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Try again" })).toBeVisible();
  project.git("commit", "-qam", "Meanwhile");
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("button", { name: "Fix with AI" })).toBeVisible({ timeout: 30_000 });
  expect(await dialog.innerText()).not.toMatch(/ucch\//);
  await page.screenshot({ path: test.info().outputPath("settle.png") });
  await dialog.getByRole("button", { name: "Save as a new branch" }).click();
  await dialog.getByRole("button", { name: "Save and settle" }).click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });
  expect(project.git("show", "clash:readme.md")).toBe("one\nSESSION\nthree");
  expect(project.git("status", "--porcelain")).toBe("");
});

test("a new session picks its branch beside the project, and where it runs in one list", async ({ page }) => {
  await page.goto(`/${project.workspaceHash}/p/${project.hash}`);
  await page.getByRole("button", { name: `New session in ${project.name}` }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("combobox", { name: "Project" })).toContainText(project.name);
  const branch = dialog.getByRole("combobox", { name: "Branch" });
  await expect(branch).toContainText("main");
  await expect(dialog.getByText("Run on")).toHaveCount(0);

  await dialog.getByRole("combobox", { name: "Where" }).click();
  await expect(page.getByText("Your devices")).toBeVisible();
  await expect(page.getByText("Servers", { exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: /This device/ })).toHaveAttribute("aria-disabled", "true");
  await page.screenshot({ path: test.info().outputPath("new-session.png") });
  await page.keyboard.press("Escape");

  await branch.click();
  await page.getByRole("option", { name: "dev" }).or(page.getByText("dev", { exact: true })).first().click();
  await expect(branch).toContainText("dev");
  await dialog.getByRole("button", { name: "Start session" }).click();
  await expect(page).toHaveURL(new RegExp(`/p/${project.hash}/[a-z0-9]+$`), { timeout: 30_000 });
  const hash = page.url().split("/").at(-1);
  const { threads } = await api(`/api/projects/${project.hash}/threads`);
  // Not the branch the project's folder is on, so it has a folder of its own.
  expect(threads.find((t: { hash: string }) => t.hash === hash)).toMatchObject({ baseBranch: "dev", branch: expect.stringMatching(/^ucch\//) });
  expect(project.git("branch", "--show-current")).toBe("main");
});
