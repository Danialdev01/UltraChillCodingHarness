#!/usr/bin/env node
/**
 * Server figures against the target: latency per endpoint (one caller, then 10 at once),
 * database queries per request (from /metrics), event-loop and memory figures.
 *   node api.mjs --label base [--n 300]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
const { values: a } = parseArgs({ options: { label: { type: "string" }, n: { type: "string", default: "300" } } });
const dir = process.env.BENCH_DIR ?? "/tmp/ucch-opt", base = "http://127.0.0.1:4711", n = Number(a.n);
const seeded = JSON.parse(readFileSync(`${dir}/out/sessions.json`, "utf8"));
const headers = { cookie: seeded.users[0].cookie };
const [ws, project] = readFileSync(`${dir}/out/routes.txt`, "utf8").trim().split("|");
const metrics = async () => (await fetch(`${base}/metrics`)).text();
const queries = (text) => { const m = new Map(); for (const l of text.split("\n")) { const x = /^db_query_seconds_count\{(.*)\} (\d+)/.exec(l); if (x) m.set(x[1], Number(x[2])); } return m; };
const etag = (await fetch(`${base}/api/bootstrap?ws=${ws}`, { headers })).headers.get("etag");
const paths = {
  bootstrap: [`/api/bootstrap?ws=${ws}`, {}], "bootstrap 304": [`/api/bootstrap?ws=${ws}`, { "if-none-match": etag }],
  me: ["/api/me", {}], workspaces: ["/api/workspaces", {}], projects: [`/api/workspaces/${seeded.sharedWorkspaceId}/projects`, {}],
  threads: [`/api/projects/${project}/threads`, {}], notes: [`/api/projects/${project}/notes`, {}],
};
const pct = (v, p) => +v.toSorted((x, y) => x - y)[Math.min(v.length - 1, Math.floor(v.length * p))].toFixed(2);
const out = {};
for (const [name, [path, extra]] of Object.entries(paths)) {
  const hit = async () => { const t = performance.now(); const r = await fetch(base + path, { headers: { ...headers, ...extra } }); const b = await r.arrayBuffer(); if (r.status >= 400) throw new Error(`${name}: ${r.status}`); return [performance.now() - t, b.byteLength]; };
  for (let i = 0; i < 30; i++) await hit();
  const before = queries(await metrics()), one = []; let size = 0;
  for (let i = 0; i < n; i++) { const [t, s] = await hit(); one.push(t); size = s; }
  const after = queries(await metrics()); let q = 0; for (const [k, v] of after) q += v - (before.get(k) ?? 0);
  const many = [], t0 = performance.now();
  await Promise.all(Array.from({ length: 10 }, async () => { for (let i = 0; i < n / 5; i++) many.push((await hit())[0]); }));
  out[name] = { bytes: size, queries: +(q / n).toFixed(1), p50: pct(one, 0.5), p95: pct(one, 0.95), p99: pct(one, 0.99), "10x p50": pct(many, 0.5), "10x p99": pct(many, 0.99), rps: Math.round(many.length / ((performance.now() - t0) / 1000)) };
}
console.table(out);
const rss = (f) => { const pid = readFileSync(`${dir}/${f}.pid`, "utf8").trim(); return Math.round(Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]) / 1024); };
const mem = { serverRssMB: rss("server"), webRssMB: rss("web") };
console.log(mem);
writeFileSync(`${dir}/api-${a.label}.json`, JSON.stringify({ ...out, mem }, null, 1));
