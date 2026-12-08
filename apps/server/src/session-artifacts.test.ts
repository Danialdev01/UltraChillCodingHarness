import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeSessionArtifacts, sessionArtifactPaths } from "./session-artifacts.js";

describe("sessionArtifactPaths", () => {
  it("finds shots, attachment folders and upload ids in event payloads", () => {
    const paths = sessionArtifactPaths([
      JSON.stringify({ output: "saved /data/w/p/.agent/browser/shots/home-desktop.png and .agent/browser/shots/2026-12-08T10-00.png" }),
      JSON.stringify({ text: '[{"name":"a.png","uploadId":"6ef1a5a8-7601-438b-a104-49152368eb51","path":".attachments/6ef1a5a8/a.png"}]' }),
      JSON.stringify({ text: "see .agent/attachments/bd7e5cb5/shot.png" }),
    ]);
    expect(paths).toEqual([
      ".agent/attachments/6ef1a5a8",
      ".agent/attachments/bd7e5cb5",
      ".agent/browser/shots/2026-12-08T10-00.png",
      ".agent/browser/shots/home-desktop.png",
      ".attachments/6ef1a5a8",
    ]);
  });

  it("ignores paths that only look alike", () => {
    expect(sessionArtifactPaths(["src/.attachments/abcdef12/x", ".agent/browser/shots/../../etc.png", "nothing here"])).toEqual([]);
  });
});

describe("removeSessionArtifacts", () => {
  let tree: string;
  beforeEach(async () => {
    tree = await mkdtemp(join(tmpdir(), "artifacts-"));
  });
  afterEach(async () => {
    await rm(tree, { recursive: true, force: true });
  });

  it("removes only the session's files, and folders it left empty", async () => {
    const shots = join(tree, ".agent/browser/shots");
    const attachments = join(tree, ".agent/attachments");
    await mkdir(shots, { recursive: true });
    await mkdir(join(attachments, "aaaaaaaa"), { recursive: true });
    await writeFile(join(attachments, ".gitignore"), "*\n");
    await writeFile(join(attachments, "aaaaaaaa", "a.txt"), "a");
    await writeFile(join(shots, "mine.png"), "x");
    await writeFile(join(shots, "theirs.png"), "x");

    const removed = await removeSessionArtifacts(tree, [
      ".agent/attachments/aaaaaaaa",
      ".agent/browser/shots/mine.png",
      ".agent/browser/shots/missing.png",
    ]);
    expect(removed).toBe(2);
    expect(await readdir(shots)).toEqual(["theirs.png"]);
    // Only its `.gitignore` was left: the attachments folder goes.
    expect(await readdir(join(tree, ".agent"))).toEqual(["browser"]);
  });

  it("never follows a link out of the tree", async () => {
    const outside = await mkdtemp(join(tmpdir(), "outside-"));
    await mkdir(join(outside, "browser/shots"), { recursive: true });
    await writeFile(join(outside, "browser/shots/x.png"), "keep");
    await symlink(outside, join(tree, ".agent"));
    expect(await removeSessionArtifacts(tree, [".agent/browser/shots/x.png"])).toBe(0);
    expect(await readdir(join(outside, "browser/shots"))).toEqual(["x.png"]);
    await rm(outside, { recursive: true, force: true });
  });
});
