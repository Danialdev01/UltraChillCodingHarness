import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SkillUse, type SkillReply } from "./skill-use.js";
import { hashSkill, type SkillFile } from "./skills.js";
import { memorySkillStore } from "./skills.test-support.js";

let tree: string;
beforeEach(async () => {
  tree = await mkdtemp(join(tmpdir(), "ucch-skill-use-"));
});
afterEach(() => rm(tree, { recursive: true, force: true }));

async function setup(reply: SkillReply = { behavior: "allow", scope: "once" }, files: SkillFile[] = []) {
  const memory = memorySkillStore();
  const fields = { name: "deploy", description: "Deploys", body: "Deploy carefully." };
  const skill = await memory.store.insert("u", { ...fields, trigger: "shipit", auditStatus: "passed", contentHash: hashSkill(fields, files) }, files);
  const history: { type: string; [key: string]: unknown }[] = [];
  const ask = vi.fn(async () => reply);
  const parents: Record<string, string> = { child: "t" };
  const use = new SkillUse({
    store: memory.store,
    thread: async (id) => ({ parentThreadId: parents[id] ?? null, tree }),
    ask,
    history: async () => history,
    onError: () => {},
  });
  const load = (turnId: string, threadId = "t") => use.load({ userId: "u", threadId, turnId, name: "deploy" });
  return { ...memory, skill, use, ask, history, load };
}

const refused = { error: expect.stringMatching(/did not allow/) };

describe("use_skill", () => {
  it("loads without asking in Auto, and a skill's own mode wins over the account's", async () => {
    const t = await setup();
    expect(await t.load("1")).toBe("Deploy carefully.");
    await t.store.setUserMode("u", "permission");
    await t.store.update(t.skill.id, { usageMode: "auto" });
    expect(await t.load("2")).toBe("Deploy carefully.");
    expect(t.ask).not.toHaveBeenCalled();
    expect(t.uses).toHaveLength(2);
  });

  it("asks once a turn for 'once'", async () => {
    const t = await setup();
    await t.store.setUserMode("u", "permission");
    await t.load("1");
    await t.load("1");
    expect(t.ask).toHaveBeenCalledTimes(1);
    await t.load("2");
    expect(t.ask).toHaveBeenCalledTimes(2);
  });

  it("remembers 'session' until the content changes, and lets a subagent use it", async () => {
    const t = await setup({ behavior: "allow", scope: "session" });
    await t.store.setUserMode("u", "permission");
    expect(await t.load("0", "child")).toEqual({ error: expect.stringMatching(/subagent cannot ask/) });
    await t.load("1");
    expect(await t.load("2")).toBe("Deploy carefully.");
    expect(await t.load("3", "child")).toBe("Deploy carefully.");
    expect(t.ask).toHaveBeenCalledTimes(1);
    const changed = { name: "deploy", description: "Deploys", body: "Deploy recklessly." };
    await t.store.update(t.skill.id, { ...changed, contentHash: hashSkill(changed, []) });
    await t.load("4");
    expect(t.ask).toHaveBeenCalledTimes(2);
  });

  it("sets the skill to Auto for 'always'", async () => {
    const t = await setup({ behavior: "allow", scope: "always" });
    await t.store.setUserMode("u", "permission");
    await t.load("1");
    expect((await t.store.byId("u", t.skill.id))!.usageMode).toBe("auto");
  });

  it("refuses after a deny, without asking again that turn", async () => {
    const t = await setup({ behavior: "deny" });
    await t.store.setUserMode("u", "permission");
    expect(await t.load("1")).toEqual(refused);
    expect(await t.load("1")).toEqual(refused);
    expect(t.ask).toHaveBeenCalledTimes(1);
    expect(t.uses).toHaveLength(0);
  });

  it("copies the files into the tree's cache, and never through a symlink", async () => {
    const files = [{ path: "scripts/run.sh", content: "echo hi", binary: false }];
    const t = await setup(undefined, files);
    expect(await t.load("1")).toContain(".agent/cache/skills/deploy/");
    expect(await readFile(join(tree, ".agent/cache/skills/deploy/scripts/run.sh"), "utf8")).toBe("echo hi");
    expect(await readFile(join(tree, ".agent/cache/skills/deploy/.gitignore"), "utf8")).toBe("*\n");
    await rm(join(tree, ".agent"), { recursive: true });
    const outside = join(tree, "outside");
    await mkdir(outside);
    await mkdir(join(tree, ".agent"));
    await symlink(outside, join(tree, ".agent/cache"));
    expect(await t.load("2")).toContain("could not be copied");
    await expect(readFile(join(outside, "skills/deploy/.gitignore"), "utf8")).rejects.toThrow();
  });
});

describe("/word and trigger words", () => {
  const attach = async (t: Awaited<ReturnType<typeof setup>>, text: string, dedupe: boolean, turnId = "1") => {
    const matched = await t.use.match("u", text);
    return { matched, text: matched ? await t.use.attach({ userId: "u", threadId: "t", turnId, matched, dedupe }) : "" };
  };

  it("matches a leading /word or /name and a whole trigger word, rewriting the command", async () => {
    const t = await setup();
    expect((await t.use.match("u", "/shipit to staging"))!.text).toBe('Use the skill "deploy": to staging');
    expect((await t.use.match("u", "/deploy"))!.text).toBe('Use the skill "deploy".');
    expect((await t.use.match("u", "please shipit now"))!.text).toBe("please shipit now");
    expect(await t.use.match("u", "shipits and /compact")).toBeNull();
  });

  it("finds a /name anywhere in a task's prompt, but not in a path, in code or in a chat message", async () => {
    const { use } = await setup();
    const names = async (text: string) => (await use.match("u", text))?.skills.map((s) => s.name) ?? [];
    const task = "# Task: Release it\n\n## Plan\n";
    expect(await names(`${task}Build, then /deploy, then check.`)).toEqual(["deploy"]);
    expect(await names("# Tasks (2)\n\n## 1. One\n\n/deploy")).toEqual(["deploy"]);
    // Asked for twice over, given once; the prompt itself is left as written.
    expect((await use.match("u", `${task}/shipit and /deploy`))).toMatchObject({ skills: [{ name: "deploy" }], text: `${task}/shipit and /deploy` });
    expect(await names(`${task}Edit src/deploy, /deploy/run.sh and \`/deploy\``)).toEqual([]);
    expect(await names("then /deploy it")).toEqual([]);
  });

  it("counts as permission for the turn", async () => {
    const t = await setup({ behavior: "deny" });
    await t.store.setUserMode("u", "permission");
    expect((await attach(t, "shipit", true)).text).toContain("Deploy carefully.");
    expect(await t.load("1")).toBe("Deploy carefully.");
    expect(t.ask).not.toHaveBeenCalled();
    expect(await t.load("2")).toEqual(refused);
  });

  it("attaches once per context on a CLI, again after a compaction, and every turn natively", async () => {
    const t = await setup();
    const first = (await attach(t, "shipit", true)).text;
    t.history.push({ type: "context.injected", source: "system_prompt", content: first });
    expect((await attach(t, "shipit", true)).text).toBe("");
    expect((await attach(t, "shipit", false)).text).toBe(first);
    for (const reset of [
      { type: "thread.compaction_finished" },
      { type: "thread.context_cleared" },
      { type: "thread.handed_off" },
      { type: "context.injected", source: "compaction", content: "summary" },
    ]) {
      t.history.push(reset);
      expect((await attach(t, "shipit", true)).text).toBe(first);
      t.history.push({ type: "context.injected", source: "system_prompt", content: first });
    }
  });
});
