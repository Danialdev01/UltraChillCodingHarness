#!/usr/bin/env -S npx tsx
/**
 * The plan12 baseline (Phase 0): what filled the context over a date range,
 * from the turn log, as Admin → Usage's Context card shows it -- input tokens
 * per turn, the share of input read from the prompt cache, tool output per
 * turn, and tool output kept out of the context -- per harness and model.
 *
 *   set -a; . ./.env; set +a
 *   npx tsx scripts/usage-report.ts [--from 2026-12-07] [--to 2026-12-13] [--json]
 *
 * `--from` and `--to` are UTC days, both included (default: the last seven
 * days up to today), or ISO instants for an exact window, `--to` excluded --
 * how a replay run (`scripts/usage-replay/`) is measured. `--json` prints the
 * figures as JSON instead of a table.
 *
 * Every turn on the server counts, whoever paid. The rows come from the
 * server's own query (`usageContext` in apps/server/src/usage-report.ts) and
 * the figures from the shared helpers, so this and the card never disagree.
 * Reads DATABASE_URL; writes nothing.
 */
import { parseArgs } from "node:util";

import { usageContextBetween } from "../apps/server/src/usage-report.ts";
import { createDatabase } from "../packages/db/src/index.ts";
import { contextFigures, sumContextRows, type UsageContextRow } from "../packages/protocol/src/usage-context.ts";

const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A bound: a UTC day's start (or, for `to`, the next day's), else an instant. */
function bound(value: string, end: boolean): Date {
  const at = DAY.test(value) ? Date.parse(`${value}T00:00:00Z`) + (end ? DAY_MS : 0) : Date.parse(value);
  if (!Number.isFinite(at)) throw new Error(`not a day or an ISO time: ${value}`);
  return new Date(at);
}

const { values } = parseArgs({
  options: {
    from: { type: "string" },
    to: { type: "string" },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log("usage: npx tsx scripts/usage-report.ts [--from YYYY-MM-DD|ISO] [--to YYYY-MM-DD|ISO] [--json]");
  process.exit(0);
}

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set: run `set -a; . ./.env; set +a` first.");
  process.exit(1);
}

const today = new Date().toISOString().slice(0, 10);
const to = bound(values.to ?? today, true);
const from = values.from ? bound(values.from, false) : new Date(to.getTime() - 7 * DAY_MS);
if (from >= to) {
  console.error(`--from (${from.toISOString()}) must be before --to (${to.toISOString()}).`);
  process.exit(1);
}

type Sum = ReturnType<typeof sumContextRows>;
/** A row as printed: its sums and the figures read from them. */
const figured = (sum: Sum) => ({ ...sum, ...contextFigures(sum) });

const db = createDatabase(url, { max: 1 });
try {
  const rows = await usageContextBetween(db, from, to);
  const byProvider = new Map<string, UsageContextRow[]>();
  for (const row of rows) byProvider.set(row.provider, [...(byProvider.get(row.provider) ?? []), row]);
  const providers = [...byProvider]
    .map(([provider, models]) => ({
      provider,
      ...figured(sumContextRows(models)),
      models: models.sort((a, b) => b.turns - a.turns).map((row) => ({ model: row.model, ...figured(row) })),
    }))
    .sort((a, b) => b.turns - a.turns);
  const report = { from: from.toISOString(), to: to.toISOString(), totals: figured(sumContextRows(rows)), providers };

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printTable(report);
  }
} finally {
  await db.$client.end();
}

function printTable(report: {
  from: string;
  to: string;
  totals: ReturnType<typeof figured>;
  providers: (ReturnType<typeof figured> & { provider: string; models: (ReturnType<typeof figured> & { model: string | null })[] })[];
}): void {
  const int = (n: number | null) => (n === null ? "-" : Math.round(n).toLocaleString("en-US"));
  const pct = (n: number | null) => (n === null ? "-" : `${(n * 100).toFixed(1)}%`);
  const usd = (n: number) => `$${n.toFixed(4)}`;
  const header = ["Harness / model", "Turns", "Input/turn", "Cache-read share", "Tool bytes/turn", "Kept out (bytes)", "Stored", "Output tokens", "Cost"];
  const line = (label: string, row: ReturnType<typeof figured>) => [
    label,
    int(row.turns),
    int(row.inputPerTurn),
    pct(row.cacheReadShare),
    int(row.toolBytesPerTurn),
    int(row.keptOutBytes),
    row.capturedOutputs ? `${int(row.capturedOutputs)} (${int(row.capturedBytes)} B)` : "-",
    int(row.outputTokens),
    usd(row.costUsd),
  ];
  const body: string[][] = [];
  for (const provider of report.providers) {
    body.push(line(provider.provider, provider));
    for (const model of provider.models) body.push(line(`  ${model.model ?? "(unknown)"}`, model));
  }
  body.push(line("Total", report.totals));
  const widths = header.map((_, i) => Math.max(header[i]!.length, ...body.map((row) => row[i]!.length)));
  const format = (row: string[]) => row.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!))).join("  ");
  console.log(`Turns from ${report.from} to ${report.to} (UTC, end excluded)\n`);
  console.log(format(header));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of body.slice(0, -1)) console.log(format(row));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  console.log(format(body.at(-1)!));
}
