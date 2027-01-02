#!/usr/bin/env node
/**
 * Times a message from its send to the start of its agent, as a window on the
 * same machine sees it. Run by agent-start.sh, which starts the server.
 *
 *   --runs N       sessions per case (5)
 *   --old-drafts   leave the model out of the draft, as the web app did before plan 19
 *   --json FILE    also write every sample
 *
 * Cases, each in a new session with its own worktree of this repository:
 *   first     the project's first session ever, its message typed for 3 s
 *   typed     a later session, its message typed for 3 s
 *   pasted    a later session, its message pasted and sent at once
 *   followup  the second message of a session, typed for 3 s
 * `started` is the CLI's first event (it has the prompt), `text` the first word.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: { workspaces: { type: "string" }, repo: { type: "string" }, runs: { type: "string", default: "5" }, "old-drafts": { type: "boolean", default: false }, json: { type: "string" } },
});
const BASE = "http://127.0.0.1:4721";
const MODEL = "claude-opus-5-6";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const json = { "content-type": "application/json", origin: BASE };

const login = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ email: "admin@load.test", password: "load-password-123" }) });
if (!login.ok) throw new Error(`login ${login.status} ${await login.text()}`);
const cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const { ticket } = await (await fetch(`${BASE}/api/ws-ticket`, { method: "POST", headers: { cookie, origin: BASE } })).json();
const bootstrap = await (await fetch(`${BASE}/api/bootstrap`, { headers: { cookie } })).json();
const workspaceId = (bootstrap.workspaces ?? bootstrap.shell?.workspaces)[0].id;

const ws = new WebSocket(`${BASE.replace("http", "ws")}/ws?ticket=${encodeURIComponent(ticket)}`);
await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
const pending = new Map();
const seen = [];
const waiters = new Set();
ws.onmessage = ({ data }) => {
  const at = performance.now();
  const frame = JSON.parse(String(data));
  if (frame.id && pending.has(frame.id)) pending.get(frame.id)(frame), pending.delete(frame.id);
  for (const stored of frame.kind === "push" ? [frame] : frame.events ?? []) {
    const event = stored.event ?? stored;
    seen.push({ at, event });
    for (const waiter of waiters) waiter({ at, event });
  }
};
const request = (frame) =>
  new Promise((resolve, reject) => {
    const id = randomUUID();
    pending.set(id, (answer) => (answer.kind === "error" ? reject(new Error(`${frame.kind} ${answer.code}: ${answer.message}`)) : resolve(answer)));
    ws.send(JSON.stringify({ ...frame, id }));
  });
const dispatch = (command) => request({ kind: "dispatch", command });
/** The first event that matches, from `since` on. */
const until = (match, since = 0, ms = 15_000) =>
  new Promise((resolve, reject) => {
    const found = seen.find((s) => s.at >= since && match(s.event));
    if (found) return resolve(found);
    const timer = setTimeout(() => (waiters.delete(waiter), reject(new Error(`nothing matched ${match}; last: ${JSON.stringify(seen.slice(-6).map((s) => s.event)).slice(0, 1_500)}`))), ms);
    const waiter = (s) => match(s.event) && (clearTimeout(timer), waiters.delete(waiter), resolve(s));
    waiters.add(waiter);
  });

async function project(name) {
  const made = await dispatch({ type: "project.create", workspaceId, name, sessionBranches: true });
  const projectId = made.events.map((e) => e.event).find((e) => e.type === "project.created").projectId;
  await request({ kind: "subscribe", topic: { name: "project", projectId } });
  const dir = join(args.workspaces, projectId);
  for (let i = 0; ; i++) {
    try {
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, stdio: "ignore" });
      break;
    } catch (error) {
      if (i > 100) throw error;
      await sleep(100);
    }
  }
  execFileSync("bash", ["-c", 'git -C "$1" archive HEAD | tar x -C "$2"', "-", args.repo, dir]);
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=b", "-c", "user.email=b@load.test", "commit", "-qm", "files"], { cwd: dir });
  return { projectId, branch: execFileSync("git", ["branch", "--show-current"], { cwd: dir, encoding: "utf8" }).trim() };
}

async function session({ projectId, branch }) {
  const made = await dispatch({ type: "thread.create", projectId, baseBranch: branch, ownFolder: true });
  const threadId = made.events.map((e) => e.event).find((e) => e.type === "thread.created").threadId;
  await request({ kind: "subscribe", topic: { name: "thread", threadId }, sinceSeq: 0 });
  await until((e) => e.type === "thread.worktree_ready" && e.threadId === threadId);
  return { threadId, rev: 0 };
}

async function message(at, typedMs) {
  const words = "please look at the server and say what it does".split(" ");
  const draft = async (text) => {
    const provider = args["old-drafts"] ? {} : { provider: "claude", model: MODEL };
    await request({ kind: "composer", threadId: at.threadId, baseRev: at.rev, draft: { text, attachments: [], reference: null, research: false, effort: "off", ...provider } });
    const last = seen.findLast(({ event }) => event.type === "composer.changed" && event.threadId === at.threadId);
    at.rev = last?.event.rev ?? at.rev + 1;
  };
  if (typedMs) for (let i = 1; i <= words.length; i++) (await draft(words.slice(0, i).join(" ")), await sleep(typedMs / words.length));
  else (await draft(words.join(" ")), await sleep(50));
  const sent = performance.now();
  const mine = (type) => (e) => type.includes(e.type) && e.threadId === at.threadId;
  await dispatch({ type: "thread.send", threadId: at.threadId, text: words.join(" "), provider: "claude", model: MODEL, effort: "off" });
  const ack = performance.now() - sent;
  const text = await until(mine(["agent.text_delta", "agent.message", "agent.turn_failed"]), sent);
  if (text.event.type === "agent.turn_failed") throw new Error(text.event.error);
  const turn = await until(mine(["turn.started"]), sent);
  const started = await until(mine(["agent.session_started"]), sent, 1_000).catch(() => text);
  await until(mine(["agent.turn_completed"]), sent);
  await sleep(300);
  const last = seen.findLast(({ event }) => event.type === "composer.changed" && event.threadId === at.threadId);
  at.rev = last?.event.rev ?? at.rev;
  return { ack, turn: turn.at - sent, started: started.at - sent, text: text.at - sent };
}

const samples = { first: [], typed: [], pasted: [], followup: [] };
await sleep(1_000);
const main = await project("start-main");
{
  const at = await session(main);
  samples.first.push(await message(at, 3_000));
}
for (let i = 0; i < Number(args.runs); i++) {
  const typed = await session(main);
  samples.typed.push(await message(typed, 3_000));
  samples.followup.push(await message(typed, 3_000));
  samples.pasted.push(await message(await session(main), 0));
}
const at = (list, q) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.ceil(q * list.length) - 1)];
for (const [name, list] of Object.entries(samples)) {
  const of = (key) => `p50 ${Math.round(at(list.map((s) => s[key]), 0.5))} max ${Math.round(Math.max(...list.map((s) => s[key])))}`;
  console.log(`${name.padEnd(9)} n=${list.length}  acked ${of("ack")}   turn.started ${of("turn")}   agent started ${of("started")}   first text ${of("text")}  ms`);
}
const metrics = await (await fetch(`${BASE}/metrics`, { headers: { authorization: "Bearer start-bench-token-1234" } })).text();
for (const line of metrics.split("\n")) if (/^warm_runs_total\{/.test(line)) console.log(line);
for (const phase of ["slot_wait", "turn_context", "pre_turn", "snapshot", "cli_setup", "first_event"]) {
  const read = (part) => Number(metrics.match(new RegExp(`^turn_phase_seconds_${part}\\{[^}]*phase="${phase}"[^}]*\\} (\\S+)`, "m"))?.[1]);
  if (read("count")) console.log(`phase ${phase.padEnd(12)} mean ${Math.round((1000 * read("sum")) / read("count"))} ms`);
}
if (args.json) writeFileSync(args.json, JSON.stringify(samples, null, 1));
process.exit(0);
