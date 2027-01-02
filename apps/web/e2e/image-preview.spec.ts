import { expect, test, type Page } from "@playwright/test";

import { API, api, COOKIE } from "./omp-thread";
import { scratchProject, send, type ScratchProject } from "./scratch-project";

/**
 * A picture attached in the chat opens whole, zooms and moves, and is drawn
 * on and cropped in the same dialog; and the top bar's tabs sit in its middle.
 *
 *   E2E_BASE_URL=http://localhost:4001 E2E_API=http://localhost:4001 E2E_WORKSPACES=<WORKSPACE_ROOT> \
 *     pnpm --filter @ucch/web e2e image-preview.spec
 */

const SHOTS = process.env.SHOTS;
let project: ScratchProject;
let href: string;
/** The composer needs an account with a key; nothing is sent with it. */
let forgetKey: (() => Promise<unknown>) | null = null;

test.beforeAll(async ({ baseURL }) => {
  const origin = new URL(baseURL ?? API).origin;
  const { keys } = await api("/api/account/keys");
  if (!keys.find((key: { provider: string }) => key.provider === "openrouter")?.configured) {
    await send(origin, "PUT", "/api/settings/openrouter", { apiKey: "sk-or-v1-mock" });
    forgetKey = () => send(origin, "PUT", "/api/settings/openrouter", { apiKey: null });
  }
  project = await scratchProject(origin);
  ({ href } = await project.session("Pictures"));
});
test.afterAll(async () => {
  await forgetKey?.();
  await project?.remove();
});
test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);
});

/** Opens the session, attaches an 1800x1000 picture and opens it. */
async function openPicture(page: Page) {
  await page.goto(href);
  const input = page.locator('input[type="file"][multiple]').first();
  await input.waitFor({ state: "attached", timeout: 40_000 });
  const data = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1800;
    canvas.height = 1000;
    const ctx = canvas.getContext("2d")!;
    const fill = ctx.createLinearGradient(0, 0, 1800, 1000);
    fill.addColorStop(0, "navy");
    fill.addColorStop(1, "teal");
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, 1800, 1000);
    ctx.fillStyle = "white";
    ctx.font = "80px sans-serif";
    ctx.fillText("top left", 20, 90);
    ctx.textAlign = "right";
    ctx.fillText("bottom right", 1780, 970);
    return canvas.toDataURL("image/png").split(",")[1]!;
  });
  await input.setInputFiles({ name: "picture.png", mimeType: "image/png", buffer: Buffer.from(data, "base64") });
  await page.getByRole("button", { name: "Open picture.png" }).click({ timeout: 20_000 });
  const dialog = page.getByRole("dialog");
  const picture = dialog.getByRole("img", { name: "picture.png" });
  await expect(picture).toBeVisible({ timeout: 20_000 });
  return { dialog, picture, pane: dialog.getByRole("group", { name: /^picture\.png, zoom/ }) };
}
type Opened = Awaited<ReturnType<typeof openPicture>>;

async function boxes({ picture, pane }: Opened) {
  return { picture: (await picture.boundingBox())!, pane: (await pane.boundingBox())! };
}
async function expectWhole(opened: Opened) {
  await expect(async () => {
    const { picture, pane } = await boxes(opened);
    expect(picture.x).toBeGreaterThanOrEqual(pane.x - 1);
    expect(picture.y).toBeGreaterThanOrEqual(pane.y - 1);
    expect(picture.x + picture.width).toBeLessThanOrEqual(pane.x + pane.width + 1);
    expect(picture.y + picture.height).toBeLessThanOrEqual(pane.y + pane.height + 1);
  }).toPass({ timeout: 5_000 });
}

test("a picture opens whole, zooms, moves, and is edited in place", async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 860 });
  const opened = await openPicture(page);
  const { dialog } = opened;
  await expectWhole(opened);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/image-open.png` });
  await expect(dialog.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("radio", { name: "Move" })).toBeChecked();
  const fit = await boxes(opened);
  const middle = { x: fit.pane.x + fit.pane.width / 2, y: fit.pane.y + fit.pane.height / 2 };

  // The buttons, and back.
  await dialog.getByRole("button", { name: "Zoom in" }).click();
  expect((await boxes(opened)).picture.width).toBeGreaterThan(fit.picture.width);
  await dialog.getByRole("button", { name: "Zoom out" }).click();
  await expectWhole(opened);

  // The wheel, then a drag moves it by as much as the pointer went, leaving no mark.
  await page.mouse.move(middle.x, middle.y);
  await page.mouse.wheel(0, -500);
  await expect.poll(async () => (await boxes(opened)).picture.width).toBeGreaterThan(fit.picture.width * 2);
  const before = (await boxes(opened)).picture;
  await page.mouse.down();
  await page.mouse.move(middle.x + 60, middle.y + 40, { steps: 4 });
  await page.mouse.up();
  const after = (await boxes(opened)).picture;
  expect(after.x - before.x).toBeCloseTo(60, 0);
  expect(after.y - before.y).toBeCloseTo(40, 0);
  const save = dialog.getByRole("button", { name: "Save" });
  await expect(save).toBeDisabled();

  // Drawing while zoomed in: the mark lands under the pointer.
  await dialog.getByRole("radio", { name: "Box" }).click();
  await page.mouse.move(middle.x - 50, middle.y - 50);
  await page.mouse.down();
  await page.mouse.move(middle.x + 50, middle.y + 50, { steps: 4 });
  await page.mouse.up();
  await expect(save).toBeEnabled();
  expect((await boxes(opened)).picture.x).toBe(after.x);
  const marked = await dialog.locator("canvas").evaluate((canvas: HTMLCanvasElement, at) => {
    const box = canvas.getBoundingClientRect();
    const x = Math.round(((at.x - box.left) * canvas.width) / box.width);
    const y = Math.round(((at.y - box.top) * canvas.height) / box.height);
    return canvas.getContext("2d")!.getImageData(x, y, 1, 1).data[3];
  }, { x: middle.x - 50, y: middle.y });
  expect(marked).toBeGreaterThan(0);

  // A label is typed where it was clicked.
  await dialog.getByRole("radio", { name: "Text" }).click();
  await page.mouse.click(middle.x + 80, middle.y + 80);
  const label = dialog.getByRole("textbox", { name: "Label text" });
  await expect(label).toBeFocused();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/image-edit.png` });
  const at = (await label.boundingBox())!;
  expect(Math.abs(at.x - middle.x - 80)).toBeLessThan(3);
  await label.fill("Look here");
  await label.press("Enter");

  // Closing asks before the edits are lost.
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Keep editing" }).click();

  // Cropped to a part, which is then the whole picture.
  await dialog.getByRole("button", { name: "Fit to window" }).click();
  await dialog.getByRole("radio", { name: "Crop" }).click();
  await page.mouse.move(middle.x - 150, middle.y - 100);
  await page.mouse.down();
  await page.mouse.move(middle.x + 150, middle.y + 100, { steps: 4 });
  await page.mouse.up();
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open picture-edited.png" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open picture.png" })).toHaveCount(0);
});

test("on a phone two fingers zoom, whatever the tool", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);
  const page = await context.newPage();
  const opened = await openPicture(page);
  const { dialog } = opened;
  await expectWhole(opened);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/image-phone.png` });
  await dialog.getByRole("radio", { name: "Pen" }).click();
  const { pane, picture } = await boxes(opened);
  const x = pane.x + pane.width / 2;
  const y = pane.y + pane.height / 2;
  const touch = await context.newCDPSession(page);
  const fingers = (type: "touchStart" | "touchMove", apart: number) =>
    touch.send("Input.dispatchTouchEvent", { type, touchPoints: [{ x: x - apart, y, id: 0 }, { x: x + apart, y, id: 1 }] });
  await fingers("touchStart", 30);
  for (const apart of [50, 70, 90]) await fingers("touchMove", apart);
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect.poll(async () => (await boxes(opened)).picture.width).toBeGreaterThan(picture.width * 2);
  await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
  await context.close();
});

test("the tabs are in the middle of the top bar", async ({ page }) => {
  await page.goto(href);
  const bar = page.locator("header").first();
  const tabs = bar.getByRole("tablist", { name: "Project view" });
  for (const width of [1838, 1500, 1280]) {
    await page.setViewportSize({ width, height: 860 });
    await expect(tabs).toBeVisible({ timeout: 40_000 });
    await expect(async () => {
      const outer = (await bar.boundingBox())!;
      const inner = (await tabs.boundingBox())!;
      expect(Math.abs(outer.x + outer.width / 2 - inner.x - inner.width / 2)).toBeLessThanOrEqual(2);
    }).toPass({ timeout: 5_000 });
  }
  for (const width of [1100, 834, 390]) {
    await page.setViewportSize({ width, height: 860 });
    await page.waitForTimeout(300);
    if (SHOTS) await bar.screenshot({ path: `${SHOTS}/bar-${width}.png` });
    expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
});
