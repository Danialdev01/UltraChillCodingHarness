import { ExecInterruptedError, type ExecResult, type Executor } from "@ucch/agent";
import { envRefsOf, normalizeWorkspacePath, refusedEnvName, type EnvRunSpec } from "@ucch/protocol";
import { EnvMasker, type EnvValue } from "./env-mask.js";
import { EnvSpecError } from "./env-request.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
/** Files looked through after a command, for a value it wrote down. */
const SCAN_FILES = 300;
const SCAN_BYTES = 2 * 1024 * 1024;

/** A command as asked for, checked: names that are safe to set, and no reference in the text itself. */
export function runSpec(args: Record<string, unknown>): EnvRunSpec {
  const command = typeof args.command === "string" ? args.command : "";
  if (!command.trim()) throw new EnvSpecError("command is empty");
  if (command.length > 20_000 || command.includes("\0")) throw new EnvSpecError("command is not valid");
  const inText = envRefsOf(command);
  if (inText.length) {
    throw new EnvSpecError(`do not write @{ENV-${inText[0]}} in the command: a command's text can be read by other processes. List the variable in variables and read it as $NAME, in single quotes or a script`);
  }
  let cwd: string | null = null;
  if (typeof args.cwd === "string" && args.cwd.trim() && args.cwd.trim() !== ".") {
    cwd = normalizeWorkspacePath(args.cwd.trim());
    if (cwd === null || args.cwd.trim().startsWith("/")) throw new EnvSpecError("cwd must be a folder in the project, relative to its root");
    cwd ||= null;
  }
  const given = Array.isArray(args.variables) ? args.variables : [];
  const variables = given.map((entry: unknown) => {
    const item = (typeof entry === "string" ? { name: entry } : (entry ?? {})) as { name?: unknown; as?: unknown };
    const name = typeof item.name === "string" ? (envRefsOf(item.name)[0] ?? item.name.trim()) : "";
    if (!name) throw new EnvSpecError("each of variables needs a name from env_list");
    const as = typeof item.as === "string" && item.as.trim() ? item.as.trim() : name;
    const refused = refusedEnvName(as);
    if (refused) throw new EnvSpecError(refused);
    return { name, as };
  });
  if (!variables.length) throw new EnvSpecError("variables is empty: use your ordinary shell for a command that needs none");
  if (new Set(variables.map((v) => v.as)).size !== variables.length) throw new EnvSpecError("two variables would have the same name in the command");
  const timeout = typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms) ? args.timeout_ms : DEFAULT_TIMEOUT_MS;
  return { kind: "run", command, cwd, variables, timeoutMs: Math.round(Math.min(MAX_TIMEOUT_MS, Math.max(1_000, timeout))) };
}

/** Runs an approved command with the values in its environment, and in no argument. */
export async function runWithEnv(spec: EnvRunSpec, values: readonly EnvValue[], executor: Executor, signal: AbortSignal): Promise<{ content: string; isError: boolean }> {
  const lookup = new Map(values.map((v) => [v.name, v.value]));
  const env: Record<string, string> = {};
  for (const { name, as } of spec.variables) {
    const value = lookup.get(name);
    if (value === undefined) throw new EnvSpecError(`no value for ${name}`);
    if (value.includes("\0")) throw new EnvSpecError(`the value of ${name} cannot be put in a command's environment`);
    env[as] = value;
  }
  const masker = new EnvMasker(values);
  let outcome: { content: string; isError: boolean };
  try {
    const result = await executor.exec(["bash", "-lc", spec.command], { ...(spec.cwd ? { cwd: spec.cwd } : {}), timeoutMs: spec.timeoutMs, signal, env });
    outcome = { content: report(result, masker), isError: result.exitCode !== 0 };
  } catch (error) {
    if (error instanceof ExecInterruptedError) {
      const why = error.reason === "timeout" ? `The command was stopped after ${spec.timeoutMs / 1000} seconds.` : "The command was cancelled.";
      outcome = { content: `${why}\n\n${report(error.result, masker)}`, isError: true };
    } else {
      outcome = { content: `Could not run the command: ${masker.mask(error instanceof Error ? error.message : String(error))}`, isError: true };
    }
  }
  const leaked = signal.aborted ? [] : await writtenDown(executor, masker, signal);
  if (leaked.length) {
    outcome.content += `\n\nWARNING: these files hold a variable's value and Git would include them. Remove the value now, and tell the person:\n${leaked.map(({ path, names }) => `- ${path}: ${names.join(", ")}`).join("\n")}`;
  }
  return outcome;
}

function report(result: ExecResult, masker: EnvMasker): string {
  if (masker.short.length) {
    return `Exit code ${result.exitCode}. The output is withheld: the value of ${masker.short.join(", ")} is too short to be hidden in it.`;
  }
  const out = masker.mask(result.stdout, result.truncated).trimEnd();
  const err = masker.mask(result.stderr, result.truncated).trimEnd();
  return [
    ...(out ? [out] : []),
    ...(err ? [`[stderr]\n${err}`] : []),
    ...(result.truncated ? ["(output cut)"] : []),
    `Exit code ${result.exitCode}.`,
  ].join("\n\n");
}

/** The changed files Git would include that now hold one of the values. Best effort: a warning, not a guard. */
async function writtenDown(executor: Executor, masker: EnvMasker, signal: AbortSignal): Promise<{ path: string; names: string[] }[]> {
  try {
    const listed = await executor.exec(["git", "ls-files", "-z", "--modified", "--others", "--exclude-standard"], { timeoutMs: 15_000, signal });
    if (listed.exitCode !== 0) return [];
    const found: { path: string; names: string[] }[] = [];
    for (const path of [...new Set(listed.stdout.split("\0").filter(Boolean))].slice(0, SCAN_FILES)) {
      const text = await executor.readFile(path, { maxBytes: SCAN_BYTES }).catch(() => null);
      const names = text === null ? [] : masker.found(text);
      if (names.length) found.push({ path, names });
    }
    return found;
  } catch {
    return [];
  }
}
