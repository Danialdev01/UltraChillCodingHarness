import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

import { API, api, COOKIE } from "./omp-thread";
import { scratchProject, send, type ScratchProject } from "./scratch-project";

/**
 * A project's Orchestrator: made when it is opened, apart from the person's
 * own sessions, and a question of any session answered once, in either place.
 * The agent's question is written to the log here; the answer starts a real
 * turn. An account with no key gets a made-up one for the run, so point the
 * server at `scripts/load/mock-openrouter.mjs` with OPENROUTER_BASE_URL.
 *
 *   E2E_BASE_URL=http://localhost:4001 E2E_API=http://localhost:4001 E2E_WORKSPACES=<WORKSPACE_ROOT> \
 *     E2E_DATABASE_URL=<the server's> pnpm --filter @ucch/web e2e orchestrator.spec
 */

const SHOTS = process.env.SHOTS;
let project: ScratchProject;
/** Gives back the account as it was: without a key. */
let forgetKey: (() => Promise<unknown>) | null = null;

function sql(text: string): void {
  const url = process.env.E2E_DATABASE_URL;
  if (!url) throw new Error("set E2E_DATABASE_URL to the server's database");
  execFileSync("psql", [url, "-v", "ON_ERROR_STOP=1", "-q", "-c", text]);
}

/** As if an agent had ended its turn in plan mode with this question. */
function askIn(threadId: string, question: string): void {
  const turnId = randomUUID();
  const text = `<plan_questions>[{"question":"${question}","type":"select","options":["Red","Blue"],"recommended":"Red"}]</plan_questions>`;
  const log = [
    { type: "user.message", threadId, text: "Plan it", plan: "draft" },
    { type: "turn.started", threadId, turnId },
    { type: "agent.message", threadId, turnId, content: [{ type: "text", text }] },
    { type: "agent.turn_completed", threadId, turnId, stopReason: "end_turn", costUsd: 0, usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
  ];
  sql(`begin;
    insert into turns (id, thread_id, seq, stop_reason, ended_at) values ('${turnId}', '${threadId}', (select coalesce(max(seq)+1,0) from turns where thread_id='${threadId}'), 'end_turn', now());
    ${log.map((event) => `insert into events (project_id, thread_id, seq, type, payload) values ('${project.id}', '${threadId}', (select coalesce(max(seq)+1,1) from events where thread_id='${threadId}'), '${event.type}', $j$${JSON.stringify(event)}$j$::jsonb);`).join("\n")}
    update threads set open_asks='{"open":[{"id":"${turnId}","kind":"plan"}]}'::jsonb, used_at=now() where id='${threadId}';
    commit;`);
}

const answers = async (threadId: string) => {
  const { enquiries } = await api(`/api/projects/${project.hash}/enquiries`);
  return enquiries.filter((e: { session: { id: string } }) => e.session.id === threadId).length as number;
};
const openTab = async (page: Page) => {
  const tab = page.getByRole("tab", { name: /^Orchestrator/ });
  // A click before the page is interactive does nothing.
  await expect(async () => {
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true", { timeout: 1_000 });
  }).toPass({ timeout: 60_000 });
};

test.beforeAll(async ({ baseURL }) => {
  const origin = new URL(baseURL ?? API).origin;
  const { keys } = await api("/api/account/keys");
  if (!keys.find((key: { provider: string }) => key.provider === "openrouter")?.configured) {
    await send(origin, "PUT", "/api/settings/openrouter", { apiKey: "sk-or-v1-mock" });
    forgetKey = () => send(origin, "PUT", "/api/settings/openrouter", { apiKey: null });
  }
  project = await scratchProject(origin);
});
test.afterAll(async () => {
  await forgetKey?.();
  // The Orchestrator may still be answering what it was told.
  await expect(async () => project?.remove()).toPass({ timeout: 60_000 });
});

test("questions reach the Orchestrator, and one answer settles both places", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);
  await page.setViewportSize({ width: 1500, height: 860 });
  const first = await project.session("Colours of the shop");
  const second = await project.session("Colours of the blog");
  askIn(first.id, "Which shop colour?");
  askIn(second.id, "Which blog colour?");

  await page.goto(`/${project.workspaceHash}`);
  await expect(page.getByRole("tab", { name: "Projects" })).toHaveCount(0);
  await openTab(page);
  await page.getByRole("navigation", { name: "Orchestrators" }).getByText(project.name).click();
  await expect(page.getByTestId("orchestrator-tag")).toBeVisible({ timeout: 90_000 });
  const stack = page.getByTestId("enquiry-stack");
  await expect(stack.getByText("Which shop colour?")).toBeVisible({ timeout: 30_000 });
  await expect(stack.getByText("1 of 2")).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/orchestrator.png` });
  const orchestratorUrl = page.url();

  // Answered here: the session gets it, and its own card is gone.
  await stack.getByLabel("Blue").check();
  await stack.getByRole("button", { name: /send/i }).click();
  await expect(stack.getByText("Which shop colour?")).toHaveCount(0);
  await expect(stack.getByText("Which blog colour?")).toBeVisible();
  expect(await answers(first.id)).toBe(0);
  await page.goto(first.href);
  await expect(page.getByText("Blue").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("plan-questions")).toHaveCount(0);

  // The Inbox lists the other one and opens the Orchestrator at it.
  await page.goto("/task");
  await page.getByRole("region", { name: "Waiting for you" }).getByRole("button", { name: /Which blog colour/ }).click();
  await expect(page.getByTestId("enquiry-stack").getByText("Which blog colour?")).toBeVisible({ timeout: 30_000 });

  // Answered in its session: gone from the Orchestrator, while its page stays open.
  const other = await context.newPage();
  await other.goto(second.href);
  await other.getByTestId("plan-questions").getByLabel("Red").check({ timeout: 90_000 });
  await other.getByTestId("plan-questions").getByRole("button", { name: /send/i }).click();
  await expect(other.getByTestId("plan-questions")).toHaveCount(0);
  await expect(page.getByTestId("enquiry-stack")).toHaveCount(0, { timeout: 20_000 });

  // The project opens on the person's own session, and the Orchestrator is not among them.
  await page.goto(`/${project.workspaceHash}/p/${project.hash}`);
  await page.waitForURL((url) => url.pathname.split("/").length === 5);
  expect(page.url()).not.toBe(orchestratorUrl.split("?")[0]);
  await page.getByRole("tab", { name: /^Sessions/ }).click();
  await expect(page.getByRole("navigation", { name: "Sessions" }).getByText("Orchestrator", { exact: true })).toHaveCount(0);
});

test("a staff session's blocked work is merged by the button, not by looking", async ({ page, context, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);
  const { hash } = await send(origin, "POST", `/api/projects/${project.hash}/orchestrator`);
  const session = await project.session("Add the prices");
  await project.file(session.hash, "prices.md", "new\n");
  // As the Orchestrator leaves work whose checks stay red.
  const stands = (state: string) =>
    sql(`update threads set orchestrator_thread_id=(select id from threads where hash='${hash}'), staff_state='${state}', staff_report='{"status":"done","summary":"Added the prices.","problem":"its checks still fail after it was asked to fix them"}'::jsonb where id='${session.id}';`);
  sql(`insert into turns (id, thread_id, seq, stop_reason, ended_at) values ('${randomUUID()}', '${session.id}', 0, 'end_turn', now());`);

  stands("checking");
  await page.goto(`${session.href}?view=git`);
  await expect(page.getByText("The Orchestrator merges this into main")).toBeVisible({ timeout: 90_000 });
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/staff-held.png` });

  stands("blocked");
  await page.reload();
  await expect(page.getByText("Its checks still fail after it was asked to fix them.")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("[data-slot=git-view]").getByRole("alert")).toHaveCount(0);
  const merge = page.getByRole("button", { name: "Merge into main", exact: true });
  await expect(merge).toBeEnabled();
  expect(project.git("log", "-1", "--format=%s", "main")).toBe("Start");
  if (SHOTS) {
    for (const [name, width, height, colorScheme] of [["light", 1500, 860, "light"], ["dark", 1500, 860, "dark"], ["phone", 390, 800, "light"], ["phone-dark", 390, 800, "dark"]] as const) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(600);
      await page.screenshot({ path: `${SHOTS}/staff-blocked-${name}.png` });
    }
  }

  await merge.click();
  await expect(page.getByText("Merged into main · 1 file")).toBeVisible({ timeout: 30_000 });
  await expect(merge).toHaveCount(0);
  expect(project.git("show", "main:prices.md")).toBe("new");
  expect(project.git("log", "-1", "--format=%s", "main")).toBe("Add the prices");
});
