/**
 * What UCCH adds to every harness's own system prompt: one shared rule set
 * for the native loop, Claude Code, Codex and OMP
 * (after t3code's `runtimeInstructions.ts`).
 *
 * Rules for editing this file:
 *
 *  - **Fixed text only.** No value is interpolated into the exported rule
 *    blocks: no path, model, date or name. They sit in the cached prefix of
 *    every turn, and a byte that changes between turns makes every turn pay
 *    full price (`documentation/solutions.md` §7). What does vary -- the
 *    harness, the model, the working directory -- goes in
 *    `buildRuntimeInfo`, which the assembly puts last.
 *  - **Short and imperative.** "Never X. Do Y." Each block stays under
 *    1,500 bytes; `apps/server/src/agent-context-budget.test.ts` fails a
 *    change that grows what any harness is handed past its recorded budget.
 *  - **A wording change is a reviewed change.** Update the snapshots
 *    (`apps/server/src/__snapshots__/cli-instructions.test.ts.snap`) and,
 *    when the size moved, `agent-context-budget.json`, in the same commit.
 *  - **Only describe tools the turn has.** Guides for a tool live with the
 *    tool (`model-routing.ts`, `widgets.ts`) and are added only where it is
 *    offered.
 */
import type { CliProviderId } from "./events.js";
import type { ReasoningEffort } from "./commands.js";

/** The rules every harness is handed: how work in UCCH differs from work at a terminal. */
export const UCCH_WORKING_RULES = [
  "## Working in UCCH",
  "",
  "You are working in a checkout UCCH manages; its path is in <runtime_info>. Keep your changes inside it.",
  "- Never commit or push. The person reviews and commits your changes from UCCH's Git view.",
  "- Ask any question in your reply: the chat is where the person reads and answers it.",
  "- Cite files as Markdown links with the path relative to the project root and a line, e.g. [agent.ts:42](apps/server/src/agent.ts:42). UCCH opens them at that line.",
  "- Your final reply is what the person reads: lead with the outcome, say what you verified and what you did not, and do not narrate plans you did not carry out.",
  "- When something fails (a test, a build, a tool), quote the error and say so. Never report a success you have not seen.",
].join("\n");

/** An ordinary (not plan-draft) turn: act, and ask only what matters. */
export const DEFAULT_MODE_RULES = [
  "## Default mode",
  "",
  "Make reasonable assumptions and carry out the request. Ask a concise question only when a missing decision would materially change the result, and say which assumption you made.",
].join("\n");

/**
 * Long work is tracked in a file the next model can read (plan6 §5): a
 * restart, a pause for server resources or a model switch loses nothing the
 * file holds. Its path is per session and goes in <runtime_info>.
 */
export const LONG_TASK_RULES = [
  "## Long tasks",
  "",
  "For a task with more than about three steps, or one likely to outlast this turn, keep a progress file at the path in <runtime_info>:",
  "- First write `# Spec` (the goal, decisions made, files involved) and `# Todo` (one `- [ ]` line per step).",
  "- Each time you finish a step, tick it (`- [x]`) before starting the next.",
  "- If the file already exists when you start (after a pause, a restart or a model change), read it first and continue from the first unticked step. Do not redo ticked work.",
  "- Keep it current: it is how the next turn, or the next model, picks up.",
  "Short tasks need no file.",
].join("\n");

/**
 * The `code_*` tools (plan7 §6): added only to a turn that has them. The
 * index sits beside grep and read, never in place of them -- the paper
 * behind it measured fewer tokens but lower answer quality when agents
 * trusted the index alone -- so the rules say when each is the better tool.
 * At most 600 bytes (`harness-instructions.test.ts`).
 */
export const CODE_INDEX_RULES = [
  "## Code index",
  "",
  "- Locate before reading: code_search or code_outline gives file:line; then read only that range.",
  "- For callers and callees use code_symbol or code_trace, not chains of grep. Run code_impact before changing shared code.",
  "- Other projects in this workspace: code_links, or pass project. Edit only your own project.",
  "- The index is of the default branch. Files you changed are marked: trust a read for those. If the index is still building, use grep and read.",
].join("\n");

/**
 * Chrome's Modern Web Guidance (`modern-web-guidance` on npm): current
 * HTML/CSS/client-side JS practice, searched from a local, pinned CLI the
 * server ships. Added only to a turn with a shell and only when the CLI is
 * installed; its command goes in <runtime_info>. The CLI harnesses also get
 * the full skill in their user-scope skills folder (`web-guidance.ts`).
 */
export const WEB_GUIDANCE_RULES = [
  "## Modern web guidance",
  "",
  "Before writing or changing HTML, CSS or client-side JS, look up current practice with the Modern Web Guidance CLI named in <runtime_info> (skill: modern-web-guidance):",
  '- `<cli> search "<2-5 word capability>"`, e.g. "light dismiss dialog"; one search per feature, no framework names.',
  '- `<cli> retrieve "<id>[,<id>]"` for the results that match, then follow the guide and its fallbacks.',
  "Run the CLI as a bare command, with no `cd`, pipe or `&&`. Skip it for backend, infrastructure and tooling work. It is local and needs no network.",
].join("\n");

/**
 * Visual quality for user-facing pages. The web guidance above is about
 * APIs; without this a model falls back to the look every generated site
 * has: system fonts, stock indigo gradients, emoji icons, centred
 * everything. Short, because it goes in every CLI session's prefix.
 */
export const DESIGN_QUALITY_RULES = [
  "## Design quality",
  "",
  "When a task builds or restyles a user-facing page or UI, design it as a senior product designer would, not as a template:",
  "- Decide a visual direction first (mood, references, audience) and keep to it. Follow the project's existing design system when it has one.",
  "- Typography carries the design: a deliberate pairing of real typefaces (self-hosted or a font service), never the bare system stack; a clear type scale, tight headings, comfortable line length.",
  "- A restrained palette: neutrals plus one accent with real contrast. Avoid the stock AI look: indigo/violet/navy gradients, glassmorphism cards, glowing blobs, emoji as icons, every section centred.",
  "- Generous, consistent spacing on one scale; a grid with intentional asymmetry; fewer, larger elements over many small cards.",
  "- Real imagery, or none: no placeholder stock photos or clip-art. Use a proper icon set.",
  "- Motion only where it explains something, and respect reduced motion. Design the mobile layout, not just let it wrap.",
].join("\n");

/**
 * Checking the result by eye: added only when the turn has the browser
 * tools, since a page built blind cannot be judged.
 */
export const VISUAL_CHECK_RULES = [
  "## Check your UI by eye",
  "",
  "After building or changing a user-facing page, run it and look at it with the browser tools: screenshot it at desktop width and at a phone width, judge it against the design rules as a critical reviewer would (alignment, hierarchy, spacing, contrast, anything that looks generic or broken), fix what you find, and check once more. Do not report UI work as done without having seen it.",
].join("\n");

/**
 * Keeping a turn's context small. Every tool call re-reads the whole
 * context, so what sits in it is paid for again on every later call.
 */
export const TOKEN_RULES = [
  "## Spend context carefully",
  "",
  "Every tool call re-reads the whole conversation, so everything you put in it is paid for again on every later call.",
  "- A build that spans many files (a site, a feature across layers): split it into parts and hand each part to a subagent with a precise brief (files, conventions, what done looks like). Each starts with a fresh context; you review and integrate.",
  "- Never print a large file or output whole: search it, read the part you need, or read it in ranges. Pipe long command output through `head`, `tail` or `grep`.",
  "- Read an image only when you need to see it. Write each file once, complete, rather than in many small rewrites.",
].join("\n");

/**
 * The same, for a subagent's own session: it starts no subagents
 * (`UCCH_SUBAGENT_RULES`), so the bullet that hands work to one is left out.
 */
export const TOKEN_RULES_SUBAGENT = TOKEN_RULES.split("\n")
  .filter((line) => !line.includes("hand each part to a subagent"))
  .join("\n");

/**
 * The project's running dev server, as a turn sees it:
 * `localUrl` is what the agent's own browser opens (loopback, which the
 * browser policy allows and which needs no preview ticket), `publicUrl`
 * what the person opens. Null when nothing is serving.
 */
export interface PreviewContext {
  localUrl: string;
  publicUrl: string | null;
}

/**
 * What a turn is told about the live preview. Interpolated, so it never
 * goes in a cached prefix: the native loop and OMP put it in
 * <runtime_info>; Claude Code and Codex get it in the message when it
 * changes (`planSessionPrefix`). `browser` is false when the turn has no
 * browser tools: it is then only told the address.
 */
export function previewNote(preview: PreviewContext, browser: boolean): string {
  const local = singleLine(preview.localUrl);
  const shown = preview.publicUrl ? ` (the person sees it at ${singleLine(preview.publicUrl)})` : "";
  return [
    "<preview>",
    `The project's dev server is running at ${local}${shown}.`,
    browser
      ? `After changing anything visible, open ${local} with the browser tools, take a browser_screenshot at mobile, tablet and desktop viewports, and fix layout or responsive problems you see before calling the work done. To show the person a screenshot or recording, embed its saved path in your reply as Markdown: ![what it shows](path).`
      : `Fetch ${local} to check what you changed.`,
    "</preview>",
  ].join("\n");
}

/** What a Claude Code or Codex session is told when the preview it was told about stops. */
export const PREVIEW_STOPPED_NOTE = "<preview>\nThe project's dev server is no longer running; the preview address you were given does not answer now.\n</preview>";

/** One project in a workspace's map: `api (this session) · laravel · github.com/acme/api`. */
export interface WorkspaceMapProject {
  name: string;
  stack: string | null;
  repo: string | null;
  self: boolean;
}

/**
 * The workspace's projects, for the code tools' `project` argument (plan7
 * §6): one line each. Interpolated, so it goes after the fixed blocks; a
 * Claude Code or Codex session keeps the one it started with in its prefix.
 * Null with fewer than two projects: there is nothing to link.
 */
export function buildWorkspaceMap(projects: readonly WorkspaceMapProject[]): string | null {
  if (projects.length < 2) return null;
  const line = (project: WorkspaceMapProject) =>
    [
      `${singleLine(project.name)}${project.self ? " (this session)" : ""}`,
      project.stack && project.stack !== "unknown" ? singleLine(project.stack) : null,
      project.repo ? singleLine(project.repo) : null,
    ]
      .filter(Boolean)
      .join(" · ");
  return [
    "<workspace_projects>",
    "This workspace's projects; pass a name as `project` to the code_* tools:",
    ...projects.slice(0, 40).map((project) => `- ${line(project)}`),
    "</workspace_projects>",
  ].join("\n");
}

/** A session's progress file, relative to its checkout: one per thread, so sessions sharing a checkout keep theirs apart. */
export function progressFileFor(threadId: string): string {
  return `.agent/progress/${threadId.slice(0, 8)}.md`;
}

/** A progress file's todo list, counted: `- [ ]` and `- [x]` lines, and the first step not yet done. */
export function progressOf(text: string): { done: number; total: number; next: string | null } {
  let done = 0;
  let total = 0;
  let next: string | null = null;
  for (const line of text.split("\n")) {
    const match = /^\s*[-*+]\s+\[([ xX])\]\s*(.*)$/.exec(line);
    if (!match) continue;
    total++;
    if (match[1] !== " ") done++;
    else next ??= match[2]!.trim().slice(0, 200) || null;
  }
  return { done, total, next };
}

/** A tool call that was still running when the server stopped a turn. */
export interface InterruptedCall {
  tool: string;
  input?: unknown;
}

/** One line for a call: its command, path or URL, else its input as JSON, cut short. */
export function describeCall(call: InterruptedCall, max = 200): string {
  const input = call.input && typeof call.input === "object" ? (call.input as Record<string, unknown>) : null;
  const key = input && ["command", "cmd", "file_path", "path", "url", "pattern", "query"].find((k) => typeof input[k] === "string");
  let detail = key ? String(input![key]) : call.input === undefined ? "" : JSON.stringify(call.input) ?? "";
  detail = detail.replace(/\s+/g, " ").trim();
  if (detail.length > max) detail = `${detail.slice(0, max - 1)}…`;
  return detail ? `${call.tool} \`${detail.replaceAll("`", "'")}\`` : call.tool;
}

/**
 * What a turn the harness continues by itself is sent (plan6 §3, §4): a
 * turn stopped for the server's limits, or cut off by a restart. A call cut
 * off by the limit reads to the model as one the person rejected, so it is
 * named here: it is often what used the memory (a command that forks
 * itself, a runaway build), and running it again unchanged only stops the
 * turn again. `progressFile`, when given, is named outright: a subagent's
 * continue points it at its own (plan15 L3a).
 */
export function continueMessage(reason: "memory" | "cpu" | "restart", interrupted?: InterruptedCall, progressFile?: string): string {
  const resource = reason === "memory" ? "memory" : "CPU";
  const why =
    reason === "restart"
      ? "The server restarted while you were working, and cut your last turn off."
      : `The server paused your last turn before it finished: it was at its ${resource} limit.`;
  const call =
    interrupted && reason !== "restart"
      ? ` Your ${describeCall(interrupted)} call was still running when the turn was stopped, so its result says it was rejected; the person did not reject it. It may be what used the ${resource}: find out why (a process that keeps spawning itself, a build or install using too much) before running it again, and do not run it again unchanged.`
      : "";
  const progress = progressFile
    ? `Read your progress file, ${progressFile}, if it exists, and continue from the first unticked step; do not redo finished work.`
    : "If this session has a progress file (see <runtime_info>), read it and continue from the first unticked step; do not redo finished work.";
  return `${why}${call} Carry on from where you stopped. ${progress}`;
}

/** Each harness's name, as the runtime info says it. */
export const HARNESS_LABELS: Record<CliProviderId | "native", string> = {
  native: "UCCH native",
  claude: "Claude Code",
  codex: "Codex",
  omp: "OMP",
  antigravity: "Antigravity",
};

/** The most of any one value the runtime info repeats. */
const MAX_RUNTIME_VALUE = 200;

/**
 * One line, with nothing that could close the block or open another:
 * whitespace collapsed, `<`, `>` and backticks removed (as t3code's
 * `toSingleLine` and `folderLabel`), and capped.
 */
function singleLine(value: string): string {
  return value.replace(/[<>`]/g, "").replace(/\s+/g, " ").trim().slice(0, MAX_RUNTIME_VALUE);
}

/**
 * The runtime-info line naming the Modern Web Guidance CLI. The server's own
 * path, never the person's input, so not cut at `MAX_RUNTIME_VALUE`: a
 * truncated command would be a broken one.
 */
export function webGuidanceLine(command: string): string {
  return `Modern Web Guidance CLI: ${command.replace(/[<>`]/g, "").replace(/\s+/g, " ").trim()}`;
}

/**
 * The turn's runtime facts, for the model to answer "which model are you?"
 * from. Interpolated, so it goes after every fixed block.
 */
export function buildRuntimeInfo(input: {
  harness: CliProviderId | "native";
  model?: string | null;
  effort?: ReasoningEffort | null;
  workspace: string;
  /** The session's progress file (`progressFileFor`), relative to the working directory. */
  progressFile?: string | null;
  /** The Modern Web Guidance CLI (`WEB_GUIDANCE_RULES`), when the turn is told to use it. */
  webGuidance?: string | null;
  /** The live preview (`previewNote`), for a harness whose prompt is rebuilt every turn. */
  preview?: string | null;
}): string {
  const model = input.model ? singleLine(input.model) : "";
  const named = model && !/^(?:auto|default)$/i.test(model) ? ` as ${model}` : "";
  const effort =
    // `off` sends no effort flag: the CLI's own default, not thinking switched off.
    input.effort === "off" ? " with its default effort" : input.effort ? ` with ${singleLine(input.effort)} effort` : "";
  return [
    "<runtime_info>",
    `In case you're asked: you're running in UCCH through the ${HARNESS_LABELS[input.harness]} harness${named}${effort}. No need to mention this otherwise.`,
    `Working directory: ${singleLine(input.workspace)}`,
    ...(input.progressFile ? [`Progress file for long tasks: ${singleLine(input.progressFile)}`] : []),
    ...(input.webGuidance ? [webGuidanceLine(input.webGuidance)] : []),
    ...(input.preview ? [input.preview] : []),
    "</runtime_info>",
  ].join("\n");
}

/** The most of a project's `.agent/` knowledge a CLI harness is handed. */
export const MAX_CLI_KNOWLEDGE_BYTES = 24_000;

/**
 * At most `maxBytes` of UTF-8, cut on a character boundary, with a marker
 * saying how much was left out (t3code's `limitSection`).
 */
export function limitSection(text: string, maxBytes: number): string {
  const encoded = new TextEncoder().encode(text);
  if (encoded.byteLength <= maxBytes) return text;
  // Back off to the start of a character, so the cut never splits one.
  let end = Math.max(0, maxBytes);
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  const head = new TextDecoder().decode(encoded.subarray(0, end));
  return `${head}\n[… ${encoded.byteLength - end} more bytes left out]`;
}
