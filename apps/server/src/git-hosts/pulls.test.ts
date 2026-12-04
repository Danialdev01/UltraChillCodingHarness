import { describe, expect, it } from "vitest";
import type { GitProvider } from "@ucch/protocol";
import { apiBaseOf, pullHost, repoOfRemote, splitDiff, type PullContext } from "./pulls.js";
import { pullContextOf } from "./pull-context.js";

type Answer = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> };

function fake(provider: GitProvider, baseUrl: string, repo: string, answer: (path: string, init: RequestInit) => Answer) {
  const calls: { url: string; path: string; init: RequestInit }[] = [];
  const api = apiBaseOf(provider, baseUrl);
  const ctx: PullContext = {
    provider,
    baseUrl,
    token: "secret",
    repo,
    fetch: async (url, init = {}) => {
      calls.push({ url, path: url.slice(api.length), init });
      const { status = 200, body = {}, text, headers = { "content-type": "application/json" } } = answer(url.slice(api.length), init);
      return new Response(text ?? JSON.stringify(body), { status, headers });
    },
  };
  return { ctx, calls };
}
const json = (init: RequestInit) => JSON.parse(String(init.body)) as Record<string, unknown>;

describe("repoOfRemote", () => {
  it("reads the repository off https, scp-style and ssh remotes", () => {
    expect(repoOfRemote("https://github.com", "https://github.com/acme/app.git")).toBe("acme/app");
    expect(repoOfRemote("https://github.com", "git@github.com:acme/app.git")).toBe("acme/app");
    expect(repoOfRemote("https://github.com", "ssh://git@github.com/acme/app")).toBe("acme/app");
    expect(repoOfRemote("https://gl.example.com/sub", "https://gl.example.com/sub/group/team/engine.git")).toBe("group/team/engine");
  });

  it("refuses another server, another path prefix, and a bare owner", () => {
    expect(repoOfRemote("https://github.com", "https://gitlab.com/acme/app.git")).toBeNull();
    expect(repoOfRemote("https://gl.example.com/sub", "https://gl.example.com/other/app.git")).toBeNull();
    expect(repoOfRemote("https://github.com", "https://github.com/acme")).toBeNull();
    expect(repoOfRemote("https://github.com", "https://github.com/acme/../app")).toBeNull();
  });
});

describe("apiBaseOf", () => {
  it("knows each host's API address", () => {
    expect(apiBaseOf("github", "https://github.com")).toBe("https://api.github.com");
    expect(apiBaseOf("github", "https://ghe.example.com")).toBe("https://ghe.example.com/api/v3");
    expect(apiBaseOf("gitlab", "https://gl.example.com/sub/")).toBe("https://gl.example.com/sub/api/v4");
    expect(apiBaseOf("gitea", "https://tea.example.com")).toBe("https://tea.example.com/api/v1");
  });
});

describe("pullContextOf", () => {
  const source = (id: string, baseUrl: string, token: string | null) => ({ id, provider: "github" as const, baseUrl, login: null, token: () => token });
  it("takes the first group's covering account, preferred first, before the next group's", () => {
    const remote = "https://github.com/acme/app.git";
    const mine = [source("a", "https://gitlab.com", "x"), source("b", "https://github.com", "mine-old"), source("c", "https://github.com", "mine-new")];
    const owner = [source("o", "https://github.com", "owner")];
    expect(pullContextOf(remote, [{ sources: mine, preferred: "c" }, { sources: owner }], fetch)?.token).toBe("mine-new");
    expect(pullContextOf(remote, [{ sources: mine }, { sources: owner }], fetch)?.token).toBe("mine-old");
    expect(pullContextOf(remote, [{ sources: [source("d", "https://github.com", null)] }, { sources: owner }], fetch)?.token).toBe("owner");
    expect(pullContextOf(remote, [{ sources: [mine[0]!] }], fetch)).toBeNull();
  });
});

describe("splitDiff", () => {
  it("cuts a many-file diff into each file's hunks", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "index 1..2 100644",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/gone.ts b/gone.ts",
      "deleted file mode 100644",
      "--- a/gone.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-bye",
      "",
    ].join("\n");
    const files = splitDiff(diff);
    expect(files.get("a.ts")).toBe("@@ -1 +1 @@\n-old\n+new\n");
    expect(files.get("gone.ts")).toBe("@@ -1 +0,0 @@\n-bye\n");
  });
});

describe("GitHub pull requests", () => {
  const pull = (n: number, extra: Record<string, unknown> = {}) => ({
    number: n,
    title: `PR ${n}`,
    state: "open",
    user: { login: "ana" },
    head: { ref: "feature", sha: "abc123" },
    base: { ref: "main" },
    html_url: `https://github.com/acme/app/pull/${n}`,
    ...extra,
  });

  it("lists them with merged ones told apart from closed", async () => {
    const { ctx, calls } = fake("github", "https://github.com", "acme/app", () => ({
      body: [pull(1), pull(2, { state: "closed", merged_at: "2026-01-01T00:00:00Z" }), pull(3, { state: "closed" })],
    }));
    const pulls = await pullHost("github").list(ctx, "all");
    expect(pulls.map((p) => [p.number, p.state])).toEqual([[1, "open"], [2, "merged"], [3, "closed"]]);
    expect(pulls[0]).toMatchObject({ author: "ana", head: "feature", base: "main" });
    expect(calls[0]!.path).toBe("/repos/acme/app/pulls?state=all&sort=updated&direction=desc&per_page=50");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer secret");
    expect(calls[0]!.url).not.toContain("secret");
  });

  it("reads one with its files, and merges, closes and comments on it", async () => {
    const { ctx, calls } = fake("github", "https://github.com", "acme/app", (path) => {
      if (path.includes("/files")) return { body: [{ filename: "a.ts", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b" }] };
      return { body: pull(7, { body: "Why", mergeable: true }) };
    });
    const host = pullHost("github");
    const detail = await host.get(ctx, 7);
    expect(detail).toMatchObject({ number: 7, body: "Why", mergeable: true, headSha: "abc123", files: [{ path: "a.ts", additions: 1 }] });
    await host.merge(ctx, 7, "squash");
    await host.setState(ctx, 7, "closed");
    await host.comment(ctx, 7, "nice", null);
    await host.comment(ctx, 7, "this line", { path: "a.ts", line: 1, commit: "abc123" });
    const writes = calls.filter((c) => c.init.method && c.init.method !== "GET");
    expect(writes.map((c) => `${c.init.method} ${c.path}`)).toEqual([
      "PUT /repos/acme/app/pulls/7/merge",
      "PATCH /repos/acme/app/pulls/7",
      "POST /repos/acme/app/issues/7/comments",
      "POST /repos/acme/app/pulls/7/comments",
    ]);
    expect(json(writes[0]!.init)).toEqual({ merge_method: "squash" });
    expect(json(writes[1]!.init)).toEqual({ state: "closed" });
    expect(json(writes[3]!.init)).toMatchObject({ commit_id: "abc123", path: "a.ts", line: 1, side: "RIGHT" });
  });

  it("passes the host's short reason on when it refuses a merge", async () => {
    const { ctx } = fake("github", "https://github.com", "acme/app", () => ({ status: 405, body: { message: "Pull Request is not mergeable" } }));
    await expect(pullHost("github").merge(ctx, 7, "merge")).rejects.toMatchObject({ status: 409, message: "GitHub refused: Pull Request is not mergeable" });
  });
});

describe("Gitea pull requests", () => {
  it("merges with `Do` and fills file hunks from the whole diff", async () => {
    const { ctx, calls } = fake("gitea", "https://tea.example.com", "acme/app", (path) => {
      if (path.endsWith(".diff")) return { text: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n", headers: { "content-type": "text/plain" } };
      if (path.includes("/files")) return { body: [{ filename: "a.ts", status: "changed", additions: 1, deletions: 1 }] };
      return { body: { number: 4, title: "t", state: "open", merged: false, head: { ref: "f" }, base: { ref: "main" } } };
    });
    const host = pullHost("gitea");
    const detail = await host.get(ctx, 4);
    expect(detail.files[0]).toMatchObject({ path: "a.ts", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b\n" });
    await host.merge(ctx, 4, "rebase");
    const merge = calls.find((c) => c.path.endsWith("/merge"))!;
    expect(merge.init.method).toBe("POST");
    expect(json(merge.init)).toEqual({ Do: "rebase" });
    expect((merge.init.headers as Record<string, string>).authorization).toBe("token secret");
  });
});

describe("GitLab merge requests", () => {
  const mr = (iid: number, state: string) => ({ iid, title: `MR ${iid}`, state, author: { username: "bo" }, source_branch: "f", target_branch: "main", web_url: "u" });

  it("lists closed as closed and merged, by iid, under the encoded project path", async () => {
    const { ctx, calls } = fake("gitlab", "https://gl.example.com", "group/team/engine", () => ({
      body: [mr(1, "opened"), mr(2, "merged"), mr(3, "closed")],
    }));
    const closed = await pullHost("gitlab").list(ctx, "closed");
    expect(closed.map((p) => [p.number, p.state])).toEqual([[2, "merged"], [3, "closed"]]);
    expect(calls[0]!.path).toMatch(/^\/projects\/group%2Fteam%2Fengine\/merge_requests\?state=all&/);
  });

  it("closes with a state event and squashes on merge; a rebase is refused", async () => {
    const { ctx, calls } = fake("gitlab", "https://gl.example.com", "g/p", () => ({ body: mr(5, "opened") }));
    const host = pullHost("gitlab");
    await host.setState(ctx, 5, "closed");
    await host.merge(ctx, 5, "squash");
    expect(json(calls[0]!.init)).toEqual({ state_event: "close" });
    expect(calls[1]!.path).toBe("/projects/g%2Fp/merge_requests/5/merge");
    expect(json(calls[1]!.init)).toEqual({ squash: true });
    await expect(host.merge(ctx, 5, "rebase")).rejects.toMatchObject({ status: 400 });
  });
});
