import { expect, test, type Page } from "@playwright/test";

/**
 * UCCH Connect (plan9): Settings → Admin → Remote access, and pairing a
 * device with a QR link.
 *
 * The suite runs under DEV_AUTH_BYPASS, where the tunnel must refuse to
 * start -- so that refusal is what is checked here, not a live tunnel (the
 * runtime is covered by `tunnel-runtime.test.ts`). Pairing works as it does
 * anywhere: one context makes the link, a second, cookie-less one opens it.
 * The approval gate cannot be seen under the bypass, where every cookie is
 * the dev user; `connect-routes.test.ts` covers it.
 */
const COOKIE = process.env.E2E_SESSION ?? "dev";

async function signedIn(page: Page, baseURL: string, path: string) {
  await page.context().addCookies([{ name: "ucch_session", value: COOKIE, url: baseURL }]);
  await page.goto(path);
}

// Remote access is hidden and disabled for now (sections.ts, index.ts).
test.skip("an admin finds Remote access under Admin, and it will not start under DEV_AUTH_BYPASS", async ({ page, baseURL }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await signedIn(page, baseURL!, "/setting/account");
  const nav = page.locator("[data-sidebar=sidebar]").first();
  await nav.getByRole("link", { name: "Remote access" }).click();
  await expect(page).toHaveURL(/\/setting\/remote-access$/);

  await expect(page.getByRole("alert").filter({ hasText: "DEV_AUTH_BYPASS" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start" })).toBeDisabled();
  await expect(page.getByRole("radiogroup", { name: "Mode" })).toBeVisible();
  await expect(page.getByRole("switch", { name: "Require approval for new devices" })).toBeVisible();

  // Starting through the API is refused the same way.
  const start = await page.request.post("/api/admin/connect/start");
  expect(start.status()).toBe(409);
  expect((await start.json()).reason).toBe("dev_auth_bypass");
  expect(errors).toEqual([]);
});

test("a pairing link signs a second browser in, once", async ({ page, baseURL, browser }) => {
  await signedIn(page, baseURL!, "/setting/account");
  await page.getByRole("button", { name: "Pair a device" }).click();
  const dialog = page.getByRole("dialog", { name: "Pair a device" });
  await dialog.getByRole("radio", { name: /Read only/ }).click();
  await dialog.getByRole("button", { name: "Make link" }).click();
  await expect(dialog.getByRole("img", { name: "QR code of the pairing link" })).toBeVisible();
  const link = await dialog.getByRole("textbox", { name: "Pairing link" }).inputValue();
  expect(link).toMatch(/\/pair#[A-Za-z0-9_-]{40,}$/);

  // The new device: no cookie of its own. The link is opened on this test's
  // server whatever origin the server put in it.
  const fresh = await browser.newContext();
  const phone = await fresh.newPage();
  const url = new URL(link);
  await phone.goto(new URL(`/pair${url.hash}`, baseURL!).toString());
  await expect(phone).not.toHaveURL(/\/pair/, { timeout: 30_000 });
  await expect(phone).not.toHaveURL(/\/login/);
  expect((await fresh.cookies()).some((c) => c.name === "ucch_session")).toBe(true);

  // The first device sees it used.
  await expect(dialog.getByText("Paired. The other device is signed in.")).toBeVisible({ timeout: 10_000 });

  // Spent: a second use is refused.
  const again = await (await browser.newContext()).newPage();
  await again.goto(new URL(`/pair${url.hash}`, baseURL!).toString());
  await expect(again.getByText(/not valid any more/)).toBeVisible();
  await fresh.close();
});

test("/pair without a link explains what to do", async ({ browser, baseURL }) => {
  const page = await (await browser.newContext()).newPage();
  await page.goto(new URL("/pair", baseURL!).toString());
  await expect(page.getByRole("heading", { name: "Pair this device" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in with a password instead" })).toBeVisible();
});
