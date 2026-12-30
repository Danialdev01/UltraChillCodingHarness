/**
 * References to a project's environment variables: `@{ENV-NAME}`.
 *
 * A reference is all the chat, the log and the model ever hold. The value
 * is put in by the server, after a person approves the use
 * (`apps/server/src/env-use.ts`). Shared by the composer, which writes
 * references, and the server, which resolves them. No zod: the browser
 * imports it.
 */

const NAME = "[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}";
const NAME_ONLY = new RegExp(`^${NAME}$`);
const REF = new RegExp(`@\\{ENV-(${NAME})\\}`, "g");

/** The tools that use variables, on every harness. */
export const ENV_TOOL_NAMES = ["env_list", "env_request", "env_run"] as const;
export type EnvToolName = (typeof ENV_TOOL_NAMES)[number];
/** The two that wait for a person: also the `toolName` of their approval cards. */
export const ENV_USE_TOOLS = ["env_request", "env_run"] as const;
export type EnvUseTool = (typeof ENV_USE_TOOLS)[number];

export function isEnvUseTool(name: string): name is EnvUseTool {
  return (ENV_USE_TOOLS as readonly string[]).includes(name);
}

/** Values shorter than this cannot be told from ordinary text, so output that may hold one is withheld. */
export const ENV_MASK_MIN = 8;
/** The most variables one request or command may use. */
export const ENV_USE_MAX_VARS = 20;

/** Whether a variable's name can be written as a reference. */
export function isEnvRefName(name: string): boolean {
  return NAME_ONLY.test(name);
}

export function formatEnvRef(name: string): string {
  return `@{ENV-${name}}`;
}

/** The names a text refers to, each once, in order. */
export function envRefsOf(text: string): string[] {
  return [...new Set([...text.matchAll(REF)].map((match) => match[1]!))];
}

/** `text` with every reference replaced by what `value` gives for its name. */
export function replaceEnvRefs(text: string, value: (name: string) => string): string {
  return text.replace(REF, (_ref, name: string) => value(name));
}

/** `text` cut into plain text and references, for showing references as chips. */
export function splitEnvRefs(text: string): ({ text: string } | { name: string })[] {
  const parts: ({ text: string } | { name: string })[] = [];
  let at = 0;
  for (const match of text.matchAll(REF)) {
    if (match.index > at) parts.push({ text: text.slice(at, match.index) });
    parts.push({ name: match[1]! });
    at = match.index + match[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at) });
  return parts;
}

/** What an approval card shows of a request; every secret is a reference. */
export interface EnvRequestSpec {
  kind: "request";
  method: string;
  url: string;
  headers: { name: string; value: string }[];
  body: string | null;
  basicAuth: { username: string; password: string } | null;
  /** A project path for the response's body. */
  saveTo: string | null;
}

export interface EnvRunSpec {
  kind: "run";
  command: string;
  /** Relative to the project's root; null for the root. */
  cwd: string | null;
  /** The variables, and the name each has in the command's environment. */
  variables: { name: string; as: string }[];
  timeoutMs: number;
}

export type EnvUseSpec = EnvRequestSpec | EnvRunSpec;

/** One use waiting for a person, as `GET /api/projects/:hash/env/requests` lists it. */
export interface EnvUseRequest {
  id: string;
  threadId: string;
  spec: EnvUseSpec;
  /** `short`: the value cannot be masked in output. */
  variables: { id: string; name: string; short: boolean }[];
  /** The website a request goes to; null for a command. */
  host: string | null;
  createdAt: string;
}

/** An approval that holds for a session. */
export interface EnvUseGrant {
  id: string;
  threadId: string;
  threadTitle: string;
  threadHash: string;
  variables: string[];
  /** The website, or the command. */
  target: string;
  kind: EnvUseSpec["kind"];
  expiresAt: string;
}

/** Why a name may not be set in a command's environment, or null. These change which programs or code run. */
export function refusedEnvName(name: string): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return `${name} is not a name a shell can use; give another with "as"`;
  const upper = name.toUpperCase();
  if (/^(LD_|DYLD_|BASH_FUNC_|GIT_CONFIG|NPM_CONFIG_|UCCH_)/.test(upper) || LOADER_NAMES.has(upper)) {
    return `${name} changes how programs load or run, so it cannot be set from a variable`;
  }
  return null;
}

const LOADER_NAMES = new Set([
  "PATH", "HOME", "SHELL", "IFS", "ENV", "BASH_ENV", "BASHOPTS", "SHELLOPTS", "PS4", "PROMPT_COMMAND", "CDPATH", "TMPDIR",
  "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "PERL5LIB", "PERL5OPT", "PERL5DB",
  "RUBYLIB", "RUBYOPT", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "PHPRC", "PHP_INI_SCAN_DIR",
  "GIT_SSH", "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_EXTERNAL_DIFF", "GIT_DIR", "GIT_WORK_TREE",
  "EDITOR", "VISUAL", "PAGER", "GIT_EDITOR", "GIT_PAGER", "LESSOPEN", "BROWSER",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "DOCKER_HOST", "DOCKER_CONFIG",
]);

export const ENV_TOOL_DESCRIPTIONS: Record<EnvToolName, string> = {
  env_list:
    "List the project's saved environment variables (API keys, tokens) by name, with their tags and links. Values are never shown to you.",
  env_request:
    "Send one HTTPS request that needs a saved environment variable. Write @{ENV-NAME} where the value goes: in a header's value, the body, the url's path or query, or basic_auth, never in the website's name. The person approves the exact request in the chat, then the server puts the value in and sends it. You get the response with the value hidden; audio, images and other files are saved in the project and you get the path. Redirects are not followed. Prefer this over env_run.",
  env_run:
    "Run one shell command that needs saved environment variables, for a script or SDK that reads them itself. The person approves the exact command in the chat; the values are then in that command's environment only, as $NAME. Never print, save or send a value anywhere else. Not for servers that keep running: at most 10 minutes. Use your ordinary shell for everything that needs no variable, and env_request for a plain API call.",
};

export const ENV_REQUEST_ID_DESCRIPTION =
  "Only after you were told that an earlier request was approved: its id, with nothing else set. It carries out exactly what was approved, once.";

/** What a turn that has the tools is told. */
export const ENV_TOOLS_GUIDE = [
  "## Environment variables",
  "The project keeps API keys and other secrets as environment variables. You only ever see a name, written @{ENV-NAME}; the server puts the value in after the person approves.",
  "To use one, call env_request for an API call, or env_run for a command or script that reads it. env_list gives the names. A reference in a message says which variable is meant; it is not an approval.",
  "Never ask for a value in the chat, never print one or write it to a file, and do not try to decrypt .agent/env.val. In code, read the variable from the environment by name.",
  "If you are told that a use is still waiting for approval, end your turn and say so: an answer starts a new turn by itself.",
].join("\n");
