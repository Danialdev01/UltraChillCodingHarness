import { expect, test } from "@playwright/test";

import { API, api, COOKIE } from "./omp-thread";

/**
 * Workspace notes in Knowledge (plan5 §3): two pages, one linking the other
 * with a [[wiki link]] and a #tag; the backlink on the target, the graph
 * opening a page on click, and `tag:` search. The pages are made over the
 * API and deleted afterwards.
 *
 *   pnpm --filter @ucch/web e2e workspace-notes
 *
 * Against `next dev`, set E2E_BASE_URL=http://localhost:3000: Next 16 blocks
 * its dev resources on 127.0.0.1, and the page never hydrates.
 */
async function send(method: string, path: string, body?: unknown) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { cookie: `ucch_session=${COOKIE}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

const tag = `e2e${Date.now().toString(36)}`;

test("link two pages, see the backlink, open one from the graph, find it by tag", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "ucch_session", value: COOKIE, domain: new URL(baseURL!).hostname, path: "/" }]);
  const { workspaces } = await api("/api/workspaces");
  const ws = workspaces.find((w: { archived: boolean }) => !w.archived);
  const base = `/api/workspaces/${ws.id}/notes`;
  const { rootId } = await send("GET", base);
  const target = (await send("POST", base, { parentId: rootId, title: `Targets ${tag}` })).note;
  const source = (await send("POST", base, { parentId: rootId, title: `Board meeting ${tag}` })).note;
  try {
    await send("PATCH", `${base}/${source.id}`, {
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "We agreed on " },
              { type: "wikiLink", attrs: { noteId: target.id, title: target.title } },
              { type: "text", text: ` for the year. #${tag}` },
            ],
          },
        ],
      },
    });

    // The target lists the meeting under Linked mentions.
    await page.goto(`/${ws.hash}/knowledge/notes/${target.id}`);
    const backlinks = page.getByRole("region", { name: "Backlinks" });
    await expect(backlinks.getByText(source.title)).toBeVisible({ timeout: 60_000 });

    // The graph draws the link; clicking the meeting's node opens it.
    await page.goto(`/${ws.hash}/knowledge/graph`);
    // The dot itself: the group's box centre falls between the dot and its label.
    const node = page.locator(`[data-node="${source.id}"] circle`);
    await expect(node).toBeVisible({ timeout: 60_000 });
    await node.click();
    await expect(page).toHaveURL(new RegExp(`/knowledge/notes/${source.id}`));

    // tag: search finds the meeting and not the target.
    await page.goto(`/${ws.hash}/knowledge/search`);
    await page.getByLabel("Search the notes").fill(`tag:#${tag}`);
    const results = page.getByRole("list", { name: "Results" });
    // Counted by link: the meeting's snippet names the target, which it links to.
    await expect(results.getByRole("link")).toHaveCount(1, { timeout: 30_000 });
    await expect(results.getByRole("link")).toHaveAttribute("href", new RegExp(`/knowledge/notes/${source.id}$`));
  } finally {
    await send("DELETE", `${base}/${source.id}`).catch(() => undefined);
    await send("DELETE", `${base}/${target.id}`).catch(() => undefined);
  }
});
