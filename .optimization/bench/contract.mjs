#!/usr/bin/env node
/**
 * Records what the API answers to an owner, a member, an outsider and a signed-out
 * visitor, and compares two recordings made on the same database.
 *   node contract.mjs record base     then, on the changed build:
 *   node contract.mjs record new && node contract.mjs diff base new
 */
import { readFileSync, writeFileSync } from "node:fs";
const dir = process.env.BENCH_DIR ?? "/tmp/ucch-opt", base = "http://127.0.0.1:4711";
const [, , mode, x, y] = process.argv;
if (mode === "diff") {
  const [p, q] = [x, y].map((l) => JSON.parse(readFileSync(`${dir}/contract-${l}.json`, "utf8")));
  const keys = [...new Set([...Object.keys(p), ...Object.keys(q)])];
  const bad = keys.filter((k) => JSON.stringify(p[k]) !== JSON.stringify(q[k]));
  for (const k of bad) console.log("DIFFERENT", k, "\n  ", JSON.stringify(p[k])?.slice(0, 300), "\n  ", JSON.stringify(q[k])?.slice(0, 300));
  console.log(`${keys.length} answers compared, ${bad.length} different`);
  process.exit(bad.length ? 1 : 0);
}
const seeded = JSON.parse(readFileSync(`${dir}/out/sessions.json`, "utf8"));
const [ws, project, long] = readFileSync(`${dir}/out/routes.txt`, "utf8").trim().split("|");
const personal = seeded.users[0].personalWorkspaceId;
const paths = [
  "/api/bootstrap", `/api/bootstrap?ws=${ws}`, "/api/bootstrap?ws=nosuchhash00", `/api/bootstrap?hint=${personal}`,
  "/api/me", "/api/workspaces", `/api/workspaces/${seeded.sharedWorkspaceId}/projects`, `/api/workspaces/${personal}/projects`,
  `/api/projects/${project}`, `/api/projects/${project}/threads`, `/api/projects/${project}/notes`, `/api/projects/${project}/commands`,
  `/api/projects/${project}/threads/${long}`, "/api/projects/nosuchhash00/threads", "/api/tasks", "/api/account/quotas", "/api/setup", "/health",
];
const who = { owner: seeded.users[0].cookie, member: seeded.users[1].cookie, "signed out": "" };
// Times, and values made afresh per process, are not part of the contract.
const VOLATILE = /^(at|now|uptime.*|fetchedAt|checkedAt|lastSeenAt|startedAt|buildId|bootId|age.*|.*Ms|rss.*|memory.*|load.*)$/i;
const clean = (v) => Array.isArray(v) ? v.map(clean) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, w]) => [k, VOLATILE.test(k) ? `<${typeof w}>` : clean(w)])) : v;
const out = {};
for (const [name, cookie] of Object.entries(who)) for (const path of paths) {
  const r = await fetch(base + path, { headers: cookie ? { cookie } : {}, redirect: "manual" });
  const text = await r.text(); let body; try { body = clean(JSON.parse(text)); } catch { body = text.slice(0, 200); }
  out[`${name} GET ${path}`] = { status: r.status, type: r.headers.get("content-type"), cache: r.headers.get("cache-control"), etag: r.headers.has("etag"), body };
  const etag = r.headers.get("etag");
  if (etag) { const again = await fetch(base + path, { headers: { cookie, "if-none-match": etag } }); out[`${name} GET ${path} (again)`] = { status: again.status, bytes: (await again.arrayBuffer()).byteLength }; }
}
writeFileSync(`${dir}/contract-${x}.json`, JSON.stringify(out, null, 1));
const count = {}; for (const v of Object.values(out)) count[v.status] = (count[v.status] ?? 0) + 1;
console.log(Object.keys(out).length, "answers recorded, by status", count);
