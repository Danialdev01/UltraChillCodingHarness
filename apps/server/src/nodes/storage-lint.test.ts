import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * plan10 C6: the modules that touch workspace bytes reach them through the
 * routed storage (`@ucch/workspace-fs/fs`), never `node:fs` directly, so a
 * workspace on a headless node works in every one of them. A type-only
 * import (`type ReadStream`) is fine; a value import is not.
 */
const ROUTED = [
  "files.ts",
  "project-files.ts",
  "git.ts",
  "clone.ts",
  "uploads.ts",
  "resource-stores.ts",
  "knowledge.ts",
  "cli-session-files.ts",
  "agent-shared-files.ts",
  "agent.ts",
  "storage.ts",
  "project-git.ts",
  "project-deletion.ts",
  "turn-snapshot.ts",
  "session-settle.ts",
  "code-index/tools.ts",
  "code-index/service.ts",
];

/** Value imports from node:fs that are allowed, by module: never workspace paths. */
const ALLOWED: Record<string, string[]> = {
  // A temp folder for an edit, outside every workspace.
  "agent-knowledge.ts": ["mkdtemp"],
};

function fsValueImports(source: string): string[] {
  const names: string[] = [];
  for (const m of source.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s+from\s+"node:fs(?:\/promises)?"/g)) {
    if (m[1]) continue;
    for (const part of m[2]!.split(",")) {
      const name = part.trim();
      if (name && !name.startsWith("type ")) names.push(name.split(/\s+as\s+/)[0]!);
    }
  }
  return names;
}

describe("workspace modules use the routed storage (plan10 C6)", () => {
  for (const file of [...ROUTED, "agent-knowledge.ts"]) {
    it(file, () => {
      const source = readFileSync(join(import.meta.dirname, "..", file), "utf8");
      const allowed = new Set(ALLOWED[file] ?? []);
      expect(fsValueImports(source).filter((n) => !allowed.has(n))).toEqual([]);
    });
  }

  it("the check itself catches a value import", () => {
    expect(fsValueImports('import { readFile } from "node:fs/promises";')).toEqual(["readFile"]);
    expect(fsValueImports('import type { ReadStream } from "node:fs";')).toEqual([]);
    expect(fsValueImports('import { constants, type ReadStream } from "node:fs";')).toEqual(["constants"]);
  });
});
