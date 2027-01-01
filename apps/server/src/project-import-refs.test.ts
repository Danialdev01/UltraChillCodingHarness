import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runGit } from "./git-exec.js";
import { IMPORTED_REFS } from "./project-import-routes.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ucch-import-refs-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

it("imports a project's branches and tags without its sessions' own", async () => {
  const [from, bare, origin] = ["from", "bare", "origin"].map((name) => join(root, name)) as [string, string, string];
  const git = (dir: string, ...args: string[]) => runGit(args, dir, 20_000);
  for (const dir of [from, bare, origin]) await mkdir(dir);
  await git(from, "init", "-q", "-b", "main");
  await git(from, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "one");
  for (const name of ["feature/x", "ucch/abcdef123456"]) await git(from, "branch", name);
  await git(from, "tag", "v1");
  const refs = async (dir: string) => (await git(dir, "for-each-ref", "--format=%(refname)")).trim().split("\n");
  for (const dir of [bare, origin]) await git(dir, "init", "-q", "--bare");

  await git(bare, "fetch", "-q", from, ...IMPORTED_REFS);
  expect(await refs(bare)).toEqual(["refs/heads/feature/x", "refs/heads/main", "refs/tags/v1"]);
  // And should one be there all the same, it does not leave.
  await git(from, "push", "-q", origin, ...IMPORTED_REFS);
  expect(await refs(origin)).toEqual(["refs/heads/feature/x", "refs/heads/main", "refs/tags/v1"]);
});
