import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeSessionArtifacts, sessionArtifactPaths } from "./session-artifacts.js";

describe("sessionArtifactPaths", () => {
  it("finds the browser's files, attachment folders and upload ids in event payloads", () => {
    const paths = sessionArtifactPaths([
      JSON.stringify({ output: "saved /data/w/p/.agent/session/shots/home-desktop.png and .agent/session/videos/flow.webm" }),
      JSON.stringify({ output: "frames .agent/session/motion/localhost-frames-2026/01.png, .agent/session/motion/localhost-frames-2026/sheet.png" }),
      JSON.stringify({ text: '[{"name":"a.png","uploadId":"6ef1a5a8-7601-438b-a104-49152368eb51","path":".agent/session/attachments/6ef1a5a8/a.png"}]' }),
    ]);
    expect(paths).toEqual([
      ".agent/attachments/6ef1a5a8",
      ".agent/session/attachments/6ef1a5a8",
      ".agent/session/motion/localhost-frames-2026",
      ".agent/session/shots/home-desktop.png",
      ".agent/session/videos/flow.webm",
      ".attachments/6ef1a5a8",
    ]);
  });

  it("still finds files in the older homes", () => {
    expect(sessionArtifactPaths(["old .agent/browser/shots/a.png and .attachments/abcdef12/x.txt"])).toEqual([
      ".agent/browser/shots/a.png",
      ".attachments/abcdef12",
    ]);
  });

  it("ignores paths that only look alike", () => {
    expect(sessionArtifactPaths(["src/.attachments/abcdef12/x", ".agent/session/shots/../../etc.png", "nothing here"])).toEqual([]);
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
    const shots = join(tree, ".agent/session/shots");
    const attachments = join(tree, ".agent/session/attachments");
    await mkdir(shots, { recursive: true });
    await mkdir(join(attachments, "aaaaaaaa"), { recursive: true });
    await writeFile(join(attachments, ".gitignore"), "*\n");
    await writeFile(join(attachments, "aaaaaaaa", "a.txt"), "a");
    await writeFile(join(shots, "mine.png"), "x");
    await writeFile(join(shots, "theirs.png"), "x");

    const removed = await removeSessionArtifacts(tree, [
      ".agent/session/attachments/aaaaaaaa",
      ".agent/session/shots/mine.png",
      ".agent/session/shots/missing.png",
    ]);
    expect(removed).toBe(2);
    expect(await readdir(shots)).toEqual(["theirs.png"]);
    // Only its `.gitignore` was left: the attachments folder goes.
    expect(await readdir(join(tree, ".agent/session"))).toEqual(["shots"]);
  });

  it("never follows a link out of the tree", async () => {
    const outside = await mkdtemp(join(tmpdir(), "outside-"));
    await mkdir(join(outside, "session/shots"), { recursive: true });
    await writeFile(join(outside, "session/shots/x.png"), "keep");
    await symlink(outside, join(tree, ".agent"));
    expect(await removeSessionArtifacts(tree, [".agent/session/shots/x.png"])).toBe(0);
    expect(await readdir(join(outside, "session/shots"))).toEqual(["x.png"]);
    await rm(outside, { recursive: true, force: true });
  });
});
