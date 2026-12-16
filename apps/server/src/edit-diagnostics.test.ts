import { execFileSync } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { diagnose } from "./edit-diagnostics.js";

let root: string;
const write = (name: string, text: string) => writeFile(join(root, name), text);
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "diagnostics-"));
  await write("tsconfig.json", '{"compilerOptions":{"strict":true,"target":"ES2022"}}');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("compares the first edit with the turn tree and checks direct importers", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  await write("a.ts", "export const a = 1;\nexport const old: number = false;");
  await write("b.ts", 'import { a } from "./a";\nexport const b: number = a;');
  git("add", ".");
  const shadow = { dir: join(root, ".git"), tree: git("write-tree") };
  await write("a.ts", '\nexport const a = "x";\nexport const old: number = false;');
  const result = await diagnose(root, ["a.ts"], shadow);
  expect(result).toContain("b.ts:2: TS2322");
  expect(result).not.toContain("a.ts:");
  expect(await diagnose(root, ["a.ts"], shadow)).toBe("");
}, 15000);

it("debounces batches, filters old lint warnings and reports reintroduced findings", async () => {
  await write("a.js", "const old = 1;");
  await write("b.ts", "export const b = 1;");
  expect(await diagnose(root, ["a.js", "b.ts"])).toBe("");
  await write("a.js", "const old = 1;\nconst unused = 2;");
  await write("b.ts", "export const b: string = 1;");
  const [a, b] = await Promise.all([diagnose(root, ["a.js"]), diagnose(root, ["b.ts"])]);
  expect(a).toBe(b);
  expect(a).toContain("a.js:2: eslint(no-unused-vars)");
  expect(a).not.toContain("a.js:1:");
  expect(a).toContain("b.ts:1: TS2322");
  await write("b.ts", "export const b = 1;");
  expect(await diagnose(root, ["b.ts"])).toBe("");
  await write("b.ts", "export const b: string = 1;");
  expect(await diagnose(root, ["b.ts"])).toContain("TS2322");
}, 15000);

it("limits entries and UTF-8 bytes and skips escaping paths", async () => {
  await symlink(join(root, "a.ts"), join(root, "alias.ts"));
  await write("a.ts", "export {};");
  expect(await diagnose(root, ["../outside.ts", "alias.ts", "README.md"])).toBe("");
  await diagnose(root, ["a.ts"]);
  await write("a.ts", Array.from({ length: 16 }, (_, i) => `export const x${i}: string = 1;`).join("\n"));
  expect((await diagnose(root, ["a.ts"])).split("\n")).toHaveLength(10);
  await write("a.ts", `export const x = ${"名".repeat(900)};`);
  const result = await diagnose(root, ["a.ts"]);
  expect(result).toContain("TS2304");
  expect(Buffer.byteLength(result)).toBeLessThanOrEqual(2048);
  expect(result).not.toContain("�");
}, 15000);
