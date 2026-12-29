import { expect, it, vi } from "vitest";
import { accountErrorPage, changeServerUrl } from "./account.js";
import { CloudSession, type CloudResponse } from "./cloud-session.js";
import { checkServer, connectPage } from "./connect.js";

const health = (body: unknown) => vi.fn(async (_url: string) => ({ json: async () => body }));
const UCCH = { status: "ok", version: "0.1.0", build: null, connections: 0, db: "ok" };

it("connects to a UCCH server by domain or URL", async () => {
  const fetch = health(UCCH);
  expect(await checkServer("ucch.example.com", fetch)).toEqual({ ok: true, origin: "https://ucch.example.com" });
  expect(fetch).toHaveBeenCalledWith("https://ucch.example.com/health");
  expect(await checkServer("http://192.168.1.5:3000/", fetch)).toEqual({ ok: true, origin: "http://192.168.1.5:3000" });
  expect((await checkServer("ucch.example.com", health({ ...UCCH, status: "degraded" }))).ok).toBe(true);
});

it("refuses anything else, without asking an unsafe address", async () => {
  const fetch = health(UCCH);
  for (const input of [null, "", "javascript:alert(1)", "http://ucch.example.com", "https://a:b@ucch.example.com"]) {
    expect((await checkServer(input, fetch)).ok).toBe(false);
  }
  expect(fetch).not.toHaveBeenCalled();
  for (const body of [null, {}, { status: "ok" }, "ok"]) expect((await checkServer("example.com", health(body))).ok).toBe(false);
  const down = async () => { throw new Error("net::ERR_NAME_NOT_RESOLVED"); };
  expect(await checkServer("example.com", down)).toMatchObject({ ok: false, error: expect.stringContaining("Could not reach example.com") });
});

it("escapes what it pre-fills, and offers Cancel only when there is a server to go back to", () => {
  const page = decodeURIComponent(connectPage({ value: '"><script>x', canCancel: false }));
  expect(page).not.toContain('"><script>x');
  expect(page).not.toContain('id="cancel"');
  expect(connectPage({ value: "", canCancel: true })).toContain(encodeURIComponent('id="cancel"'));
});

it("offers another server when this one cannot be reached", () => {
  expect(decodeURIComponent(accountErrorPage("https://ucch.example.com", "down"))).toContain(changeServerUrl("https://ucch.example.com"));
});

it("drops the old server's late answer after a change", async () => {
  const identity = { owner: null as string | null, signedInAs: null as string | null };
  let answer!: (response: CloudResponse) => void;
  const session = new CloudSession(() => new Promise((resolve) => (answer = resolve)), () => identity, async () => {});
  const asked = session.refresh();
  session.reset();
  answer({ ok: true, status: 200, json: async () => ({ userId: "old" }) });
  await asked;
  expect(identity).toEqual({ owner: null, signedInAs: null });
  expect(session.profile).toBeNull();
});
