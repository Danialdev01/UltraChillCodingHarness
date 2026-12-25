import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";

import { registerWritingAssistRoutes, type WritingAssistDeps } from "./writing-assist-routes.js";

const THREAD = "11111111-1111-4111-8111-111111111111";
let app: ReturnType<typeof Fastify> | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

function build(overrides: Partial<WritingAssistDeps> = {}) {
  app = Fastify();
  registerWritingAssistRoutes(app, { userFor: async () => "user", canRead: async () => true, ask: async () => "Run the tests", ...overrides });
  const post = (path: string, payload: object, id = THREAD) => app!.inject({ method: "POST", url: `/api/threads/${id}/${path}`, payload });
  return { guess: (turn = "t1") => post("next-prompt", { turn }), check: (sentences: string[] = ["fix teh bug"]) => post("check-text", { sentences }), post };
}

it("is for people who can read the session", async () => {
  const out = build({ userFor: async () => null });
  expect([(await out.guess()).statusCode, (await out.check()).statusCode]).toEqual([401, 401]);
  await app!.close();
  const other = build({ canRead: async () => false });
  expect([(await other.guess()).statusCode, (await other.check()).statusCode]).toEqual([404, 404]);
  expect((await other.post("next-prompt", { turn: "t" }, "nope")).statusCode).toBe(404);
});

it("pays for one guess a turn, however many tabs ask", async () => {
  const ask = vi.fn(async () => "Run the tests");
  const { guess } = build({ ask });
  const all = await Promise.all([guess(), guess()]);
  expect([...all, await guess()].map((r) => r.json())).toEqual(Array(3).fill({ text: "Run the tests" }));
  expect(ask).toHaveBeenCalledTimes(1);
  await guess("t2");
  expect(ask).toHaveBeenCalledTimes(2);
});

it("answers a failure with no suggestion, and may ask again", async () => {
  const ask = vi.fn(async (): Promise<string> => {
    throw new Error("limit reached");
  });
  const { guess, check } = build({ ask });
  expect((await guess()).json()).toEqual({ text: null });
  await guess();
  expect(ask).toHaveBeenCalledTimes(2);
  const checked = await check();
  expect([checked.statusCode, checked.json()]).toEqual([200, { checked: false, fixes: [] }]);
});

it("returns the fixes, and refuses too much text", async () => {
  const { check } = build({ ask: async () => '[{"sentence":0,"wrong":"teh","suggestion":"the","reason":"typo"}]' });
  expect((await check()).json()).toEqual({ checked: true, fixes: [{ sentence: 0, wrong: "teh", suggestion: "the", reason: "typo" }] });
  expect((await check([])).statusCode).toBe(400);
  expect((await check(Array(21).fill("a"))).statusCode).toBe(400);
  expect((await check(["a".repeat(4_001)])).statusCode).toBe(400);
});

it("limits checks and guesses by the minute", async () => {
  let now = 0;
  const { check, guess } = build({ now: () => now });
  for (let i = 0; i < 20; i++) expect((await check()).statusCode).toBe(200);
  expect((await check()).statusCode).toBe(429);
  for (let i = 0; i < 10; i++) expect((await guess(`t${i}`)).statusCode).toBe(200);
  expect((await guess("t11")).statusCode).toBe(429);
  now = 60_001;
  expect((await check()).statusCode).toBe(200);
});

it("stops the check before when a newer one comes", async () => {
  const signals: AbortSignal[] = [];
  const { check } = build({
    ask: ({ signal }) =>
      new Promise((resolve, reject) => {
        signals.push(signal);
        if (signals.length === 2) resolve("[]");
        signal.addEventListener("abort", () => reject(new Error("stopped")));
      }),
  });
  const first = check();
  await vi.waitFor(() => expect(signals).toHaveLength(1));
  expect((await check()).json().checked).toBe(true);
  expect((await first).json().checked).toBe(false);
});
