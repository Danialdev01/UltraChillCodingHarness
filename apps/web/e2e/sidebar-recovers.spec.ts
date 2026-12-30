import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { COOKIE, newThread } from "./omp-thread";

/**
 * A sidebar that missed a turn's end puts itself right, without a reload.
 * The server is a running one with `DEV_AUTH_BYPASS=true` and a project; what
 * goes wrong on the way to it is made up here.
 *
 *   pnpm --filter @ucch/web e2e sidebar-recovers.spec
 */

const LIST = /\/api\/workspaces\/[^/]+\/sessions\?archived=1$/;

/** The real session list, with this session paused for as long as `paused()` says; a request `hangs()` names is never answered. */
async function sessionList(page: Page, threadId: string, paused: () => boolean, hangs: () => boolean = () => false) {
  await page.route(LIST, async (route) => {
    if (hangs()) return;
    const asPaused = paused();
    const response = await route.fetch();
    const body = await response.json();
    for (const row of body.sessions) if (row.id === threadId) row.status = asPaused ? "paused" : "idle";
    await route.fulfill({ response, json: body });
  });
}

async function open(context: BrowserContext, page: Page, baseURL: string, href: string) {
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL).hostname, path: "/" }]);
  await page.goto(href);
  await expect(page.getByTestId("paused-card")).toBeVisible({ timeout: 90_000 });
}

test("a failed subscription and a request that hangs do not leave a session paused", async ({ page, context, baseURL }) => {
  const { threadId, href } = await newThread(new URL(baseURL!).origin, "sidebar spec");
  let paused = true;
  let broken = true;
  let held = 0;
  await sessionList(page, threadId, () => paused, () => !paused && held++ === 0);
  // The server fails to make the workspace's subscription until `broken` is over.
  let asked = 0;
  await page.routeWebSocket(/\/ws\?/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      const frame = JSON.parse(String(message));
      if (frame.kind === "subscribe" && frame.topic.name === "workspace") {
        asked++;
        if (broken) return socket.send(JSON.stringify({ kind: "error", id: frame.id, code: "internal", message: "busy" }));
      }
      server.send(message);
    });
  });
  await open(context, page, baseURL!, href);
  expect(asked).toBeGreaterThan(0);

  // The turn ends unheard, and the first reading after it never comes back.
  paused = false;
  broken = false;
  await expect(page.getByTestId("paused-card")).toHaveCount(0, { timeout: 75_000 });
  expect(held).toBeGreaterThan(1);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/sidebar-recovered.png` });
});

test("Resume now on a pause that is over takes the box away, with no error", async ({ page, context, baseURL }) => {
  const { threadId, href } = await newThread(new URL(baseURL!).origin, "resume spec");
  let paused = true;
  await sessionList(page, threadId, () => paused);
  await open(context, page, baseURL!, href);
  paused = false;
  await page.getByRole("button", { name: "Resume now" }).click();
  await expect(page.getByTestId("paused-card")).toHaveCount(0);
  await expect(page.getByText("you have no paused turn")).toHaveCount(0);
});
