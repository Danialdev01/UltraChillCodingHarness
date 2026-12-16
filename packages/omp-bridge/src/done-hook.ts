import { readFile } from "node:fs/promises";
import { callCollaboration } from "./spawn.js";

function editPaths(tool: string, input: Record<string, unknown>): string[] {
  if (["Edit", "Write", "MultiEdit"].includes(tool)) {
    return typeof input.file_path === "string" ? [input.file_path] : [];
  }
  if (tool !== "apply_patch") return [];
  const patch = input.command ?? input.input ?? input.patch;
  if (typeof patch !== "string") return [];
  const paths = new Set<string>();
  for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) {
    paths.add(match[1]!.trim());
    if (paths.size === 100) break;
  }
  return [...paths];
}

async function main() {
  const file = process.env.UCCH_BRIDGE_ENV_FILE;
  if (!file) return;
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  const event = JSON.parse(input);
  const stop = event.hook_event_name === "Stop";
  if (!stop && event.hook_event_name !== "PostToolUse") return;
  const paths = stop ? [] : editPaths(event.tool_name, event.tool_input);
  if (!stop && !paths.length) return;
  const { UCCH_SCHEDULER_SOCK: schedulerSock, UCCH_BRIDGE_TOKEN: leaseToken } = JSON.parse(await readFile(file, "utf8"));
  if (typeof schedulerSock !== "string" || typeof leaseToken !== "string") return;
  // stop_hook_active is a boolean. Only the turn's scheduler knows the round count.
  const result = await callCollaboration({ schedulerSock, leaseToken }, stop ? "done_gate" : "edit_diagnostics",
    stop ? {} : { paths }, undefined, stop ? 1_850_000 : 8_000);
  if ("error" in result || !result.text.trim()) return;
  console.log(JSON.stringify(stop ? { decision: "block", reason: result.text }
    : { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: result.text } }));
}

// Missing credentials, malformed input and transport failures must never block a turn.
void main().catch(() => {});
