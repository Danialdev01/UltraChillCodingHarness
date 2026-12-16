import { spawnSync } from "node:child_process";
import { failingOnAdoption } from "../oxlint.config.js";

const result = spawnSync("oxlint", [".", "--format", "json"], {
  encoding: "utf8",
  env: { ...process.env, UCCH_LINT_DEBT: "1" },
  maxBuffer: 128 * 1024 * 1024,
  stdio: ["ignore", "pipe", "inherit"],
});
if (result.error) throw result.error;
if (result.status !== 0 && result.status !== 1) {
  throw new Error(`Oxlint stopped with ${result.signal ?? result.status}`);
}

const counts = new Map<string, number>(Object.keys(failingOnAdoption).map((name) => [name, 0]));
const report: { diagnostics: { code?: string; message: string }[] } = JSON.parse(result.stdout);
for (const diagnostic of report.diagnostics) {
  const match = diagnostic.code?.match(/^(.+)\((.+)\)$/);
  if (!match) throw new Error(diagnostic.message);
  const [, plugin, rule] = match;
  const name = plugin === "eslint" ? rule : `${plugin}/${rule}`;
  const count = counts.get(name);
  if (count !== undefined) counts.set(name, count + 1);
}
for (const [name, count] of [...counts].sort(([a, x], [b, y]) => x - y || a.localeCompare(b))) {
  process.stdout.write(`${count}\t${name}\n`);
}
