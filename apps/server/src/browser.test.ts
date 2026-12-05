import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { BrowserManager } from "@ucch/browser";
import { browserNotifier, browserRefusal, registerBrowserRoutes } from "./browser.js";
import type { ProjectSummary } from "./workspaces.js";

describe("browserRefusal", () => {
  const policy = { allowPrivate: false, deniedLocalPorts: [3001] };

  it("lets pages reach the projects' dev servers on loopback, but not the harness's API", async () => {
    expect(await browserRefusal(new URL("http://localhost:5173/"), policy)).toBeNull();
    expect(await browserRefusal(new URL("http://127.0.0.1:3000/app"), policy)).toBeNull();
    expect(await browserRefusal(new URL("http://[::1]:8080/"), policy)).toBeNull();
    expect(await browserRefusal(new URL("http://127.0.0.1:3001/api/workspaces"), policy)).toMatch(/harness itself/);
  });

  it("refuses private and link-local networks unless allowed", async () => {
    expect(await browserRefusal(new URL("http://169.254.169.254/latest/meta-data"), policy)).toMatch(/private/);
    expect(await browserRefusal(new URL("http://10.0.0.5/"), policy)).toMatch(/private/);
    expect(await browserRefusal(new URL("http://192.168.1.1/"), policy)).toMatch(/private/);
    expect(await browserRefusal(new URL("http://10.0.0.5/"), { ...policy, allowPrivate: true })).toBeNull();
  });

  it("refuses other schemes and allows public addresses", async () => {
    expect(await browserRefusal(new URL("file:///etc/passwd"), policy)).toMatch(/not allowed/);
    expect(await browserRefusal(new URL("ftp://1.1.1.1/"), policy)).toMatch(/not allowed/);
    expect(await browserRefusal(new URL("https://1.1.1.1/"), policy)).toBeNull();
  });
});

describe("browserNotifier", () => {
  it("coalesces a burst of changes into one notice per project", async () => {
    const seen: string[] = [];
    const notify = browserNotifier((projectId, event) => seen.push(`${projectId}:${event.type}`));
    notify("p1");
    notify("p1");
    notify("p2");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(seen.sort()).toEqual(["p1:resource.changed", "p2:resource.changed"]);
  });
});

describe("design snapshot route", () => {
  const build = (browser: Partial<BrowserManager> | undefined, project: ProjectSummary | null = { id: "p1" } as ProjectSummary) => {
    const app = Fastify();
    registerBrowserRoutes(app, {
      browser: browser as BrowserManager | undefined,
      unavailable: browser ? null : "The browser is turned off on this server (BROWSER_ENABLED=false).",
      projectFor: async () => project,
      principalFor: async () => null,
      threadInProject: async () => false,
      workspaceRoot: "/tmp",
    });
    return app;
  };
  const body = { html: "<p>hi</p>", width: 100, height: 50, pixelRatio: 2 };

  it("draws the part with the project's browser", async () => {
    const calls: unknown[] = [];
    const app = build({
      renderHtml: async (...args: unknown[]) => {
        calls.push(args);
        return Buffer.from("png");
      },
    } as Partial<BrowserManager>);
    const res = await app.inject({ method: "POST", url: "/api/projects/h/design/snapshot", payload: body });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.body).toBe("png");
    expect(calls).toEqual([["p1", "<p>hi</p>", { width: 100, height: 50, pixelRatio: 2 }]]);
  });

  it("says why when there is no browser, and refuses bad input and unknown projects", async () => {
    const none = await build(undefined).inject({ method: "POST", url: "/api/projects/h/design/snapshot", payload: body });
    expect(none.statusCode).toBe(409);
    expect(none.json().error).toContain("BROWSER_ENABLED");
    const bad = await build({ renderHtml: async () => Buffer.from("") } as Partial<BrowserManager>).inject({
      method: "POST",
      url: "/api/projects/h/design/snapshot",
      payload: { html: "", width: 0, height: 50 },
    });
    expect(bad.statusCode).toBe(400);
    const missing = await build({} as Partial<BrowserManager>, null).inject({ method: "POST", url: "/api/projects/h/design/snapshot", payload: body });
    expect(missing.statusCode).toBe(404);
  });
});
