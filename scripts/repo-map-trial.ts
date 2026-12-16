// pnpm exec tsx scripts/repo-map-trial.ts [saved-code_architecture.txt]
// --pairs emits JSONL for a replay runner. This script never invokes a provider.
// The index is built before task setup, like the default-branch code index.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import replay from "./usage-replay/prompts.json" with { type: "json" };

// Source locations from the replay checks. Used only for scoring, never ranking.
const targets: Record<string, string[]> = {
  "fix-chat-export-fence": ["apps/server/src/chat-export.ts"],
  "fix-web-typecheck": ["apps/web/src/lib/stats-format.ts"],
  "fix-usage-report-wall-steps": ["apps/server/src/usage-report.ts"],
  "refactor-usage-report-joins": ["apps/server/src/usage-report.ts"],
  "refactor-sparkline-file": ["apps/web/src/components/usage/usage-section-cards.tsx"],
  "research-turn-tokens-path": ["packages/providers/src/claude.ts", "apps/server/src/agent.ts", "apps/server/src/engine.ts"],
  "research-migrations-on-boot": ["packages/db/src/bootstrap.ts", "apps/server/src/index.ts"],
  "ui-tool-error-threshold": ["apps/web/src/components/usage/usage-cost-cards.tsx"],
  "ui-days-left-note": ["apps/web/src/components/usage/usage-cost-cards.tsx"],
  "debug-usage-history-cache": ["apps/server/src/usage-history.ts"],
};

const estimate = (s: string) => Math.ceil(s.length / 4);

// Approximate fan-in by distinct files with named imports. Skip ambiguous
// declarations instead of attributing a common name to every exporter.
export function rankedMap(files: Map<string, string>, budget = 1000) {
  const owners = new Map<string, string | null>();
  const counts = new Map<string, number>();
  for (const [path, source] of files) {
    for (const [, name] of source.matchAll(/^export (?:default )?(?:async )?(?:function|class|interface|type|enum|const) (\w+)/gm)) {
      if (name) owners.set(name, owners.has(name) && owners.get(name) !== path ? null : path);
    }
    const imports = new Set<string>();
    for (const [, list] of source.matchAll(/^import\s+(?:type\s+)?\{([^{}]*)\}\s+from\s+["']/gm)) {
      for (const item of list?.split(",") ?? []) {
        const name = item.trim().replace(/^type\s+/, "").match(/^\w+/)?.[0];
        if (name) imports.add(name);
      }
    }
    for (const name of imports) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  let map = "";
  for (const [name] of [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b, "en"))) {
    const path = owners.get(name);
    if (!path) continue;
    const next = map + path + " " + name + "\n";
    if (estimate(next) <= budget) map = next;
  }
  return map;
}

function snapshot(commit: string) {
  const git = (...args: string[]) => execFileSync("git", args, { maxBuffer: 128 * 1024 * 1024 });
  const paths = git("ls-tree", "-r", "--name-only", "-z", commit).toString().split("\0")
    .filter(path => /^(apps|packages)\/[^/]+\/src\/.*\.tsx?$/.test(path) && !path.endsWith(".test.ts"));
  const blobs = execFileSync("git", ["cat-file", "--batch"], {
    input: paths.map(path => commit + ":" + path + "\n").join(""),
    maxBuffer: 128 * 1024 * 1024,
  });
  let offset = 0;
  const files = new Map<string, string>();
  for (const path of paths) {
    const end = blobs.indexOf(10, offset);
    const size = blobs.toString("utf8", offset, end).match(/ blob (\d+)$/)?.[1];
    if (size === undefined) throw new Error("Missing pinned blob " + path);
    files.set(path, blobs.toString("utf8", end + 1, end + 1 + Number(size)));
    offset = end + 2 + Number(size);
  }
  return files;
}

export function pairs(map: string) {
  return replay.tasks.flatMap(task => ([ "baseline", "map" ] as const).map(arm => ({
    commit: replay.commit, ...task, arm, context: arm === "map" ? map : "",
  })));
}

export function score(context: string) {
  const rows = replay.tasks.map(({ id, prompt }) => {
    const paths = targets[id];
    if (!paths) throw new Error("Missing replay target for " + id);
    return {
      id, estimatedInput: estimate(context + prompt),
      hits: paths.filter(path => context.includes(path)),
      newHints: paths.filter(path => context.includes(path) && !prompt.includes(path)),
    };
  });
  return {
    estimatedContext: estimate(context),
    estimatedInitialInput: rows.reduce((sum, row) => sum + row.estimatedInput, 0),
    tasksWithHints: rows.filter(row => row.newHints.length).map(row => row.id),
    tasksWithTarget: rows.filter(row => row.hits.length).length,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const map = rankedMap(snapshot(replay.commit));
  const arg = process.argv[2];
  if (arg === "--pairs") {
    for (const pair of pairs(map)) console.log(JSON.stringify(pair));
  } else {
    console.log(JSON.stringify({
      commit: replay.commit, tasks: replay.tasks.length, estimate: "4 characters/token, initial context and prompt only",
      baseline: score(""), map: score(map),
      architectureSnapshot: arg ? score(readFileSync(arg, "utf8").trimEnd()) : undefined,
      firstTryPassRate: null, totalInputTokens: null,
      decision: "Drop default injection. Offline coverage cannot establish either adoption criterion.",
    }, null, 2));
  }
}
