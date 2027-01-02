import type { DomainEvent } from "@ucch/protocol";
import { ENV_TOOL_NAMES } from "@ucch/protocol/plain";
import { toJsonSchema, type ToolSchema } from "./schema.js";
import { coordinationTools } from "./tools/coordination.js";
import { KNOWLEDGE_TOOL_NAMES, KNOWLEDGE_WRITE_TOOLS, knowledgeTools } from "./tools/knowledge.js";
import { CODE_INDEX_TOOL_NAMES, codeIndexTools } from "./tools/code-index.js";
import { DB_TOOL_NAMES, databaseTools } from "./tools/database.js";
import { envTools } from "./tools/env.js";
import { OUTPUT_TOOL_NAMES, outputTools } from "./tools/outputs.js";
import type { OutputStore, ToolContext } from "./tool.js";
import type { AnyTool } from "./tool.js";
import { deleteFile, editFile, listDir, readFile, writeFile } from "./tools/fs.js";
import { glob, grep } from "./tools/search.js";
import { bash } from "./tools/shell.js";
import { currentTime, ping } from "./tools/system.js";
import {
  docChart,
  docCheck,
  docDiagram,
  docEdit,
  docInspect,
  docRead,
  docRender,
  docSkill,
} from "./tools/documents.js";
import { researchBrowse, researchRead, researchSearch } from "./tools/research.js";
import { attachUpload } from "./tools/uploads.js";
import { browserTools, videoReadTool } from "./tools/browser.js";
import { BROWSER_ENTRY, BROWSER_TOOL_NAMES, type BrowserToolset } from "@ucch/browser/tools";
import { webFetch, webSearch } from "./tools/web.js";
import { showWidget } from "./tools/widget.js";
import { imageGenerate } from "./tools/images.js";
import { useSkill } from "./tools/skills.js";
import { EVALUATOR_TOOLS, evaluatorTools, RUN_TOOLS, runTools } from "./tools/runs.js";
import { orchestratorTools, staffTools } from "./tools/orchestrator.js";

/**
 * Every tool, in the one order that exists.
 *
 * `documentation/solutions.md` §7 names non-deterministic tool ordering as a silent prompt-cache
 * invalidator. The tool block is the first thing in the cached prefix, so one
 * changed byte costs the whole turn's cache -- and nothing about the reply
 * looks wrong when it happens, which is what makes it worth this much care.
 *
 * So: order comes from this one frozen array literal. Presets filter, never
 * reorder. No sorting, no `Object.keys`, no `Set` iteration.
 */
export const ALL: readonly AnyTool[] = Object.freeze([
  readFile,
  listDir,
  writeFile,
  editFile,
  glob,
  grep,
  bash,
  currentTime,
  ping,
  webSearch,
  webFetch,
  // Appended rather than slotted in beside the file tools: the array's order
  // is the cached prompt prefix, and adding at the end is the one edit that
  // does not move every tool after it.
  attachUpload,
  deleteFile,
  // The research pipeline. At the end for the reason above, and offered on
  // the `research` preset alone -- see `RESEARCH_ONLY`.
  researchSearch,
  researchRead,
  researchBrowse,
  // The document pipeline. At the end for the same reason, and offered on
  // the `documentation` preset alone -- see `DOCUMENTATION_ONLY`.
  docSkill,
  docRead,
  docInspect,
  docEdit,
  docRender,
  docDiagram,
  docChart,
  docCheck,
  // Inline widgets. At the end for the reason above; withheld when the
  // workspace turns widgets off (`RegistryOptions.widgets`).
  showWidget,
  ...coordinationTools,
  // Before the browser group, which grows once it is opened.
  videoReadTool,
  // The shared browser. At the end for the reason above; withheld unless
  // the server has a browser and the workspace allows it
  // (`RegistryOptions.browser`).
  ...browserTools,
  // The workspace's knowledge: notes, Resources, knowledge bases. At the end
  // for the reason above; offered only where the server binds them
  // (`RegistryOptions.knowledge`).
  ...knowledgeTools,
  // The code index (plan7 §5). At the end for the reason above; offered
  // only where the server binds it (`RegistryOptions.codeIndex`).
  ...codeIndexTools,
  // The workspace's saved databases. At the end for the reason above;
  // offered only where the server binds them (`RegistryOptions.database`).
  ...databaseTools,
  // Image generation. At the end for the reason above; offered only where
  // the server binds it (`RegistryOptions.images`).
  imageGenerate,
  // The person's skills. At the end for the reason above; offered only
  // where the server binds them (`RegistryOptions.skills`), on every preset
  // but `minimal`.
  useSkill,
  // The way back to hidden tool output (plan12). At the end for the reason
  // above; offered only where the server binds the store
  // (`RegistryOptions.outputs`), on every preset.
  ...outputTools,
  // A run's feature list (plan15 L2). At the end for the reason above;
  // offered only on a run's turns (`RegistryOptions.runs`).
  ...runTools,
  // A run evaluator's verdict and evidence (plan15 L5b): only in its session
  // (`RegistryOptions.evaluator`).
  ...evaluatorTools,
  // The project's environment variables. At the end for the reason above;
  // offered only where the server binds them (`RegistryOptions.env`).
  ...envTools,
  // An Orchestrator's tools, and a staff session's report (plan20): only to
  // the one or the other (`RegistryOptions.role`).
  ...orchestratorTools,
  ...staffTools,
]);

const ORCHESTRATOR_ONLY: readonly string[] = orchestratorTools.map((tool) => tool.name);
const STAFF_ONLY: readonly string[] = staffTools.map((tool) => tool.name);

/**
 * `research` is the pipeline behind the composer's Research toggle: the
 * research tools in place of `web_search` and `web_fetch`, every read tool,
 * and enough of the write tools to save what was found. No shell, and
 * nothing that deletes.
 *
 * `documentation` is the pipeline behind the composer's Documentation
 * toggle: the document tools, every read tool, the file writes (the source
 * of a document is a Markdown file), placing attachments, and the web for
 * facts. No shell: the brief is typed tools, and the scripts own how.
 */
export type ToolPreset = "readonly" | "minimal" | "standard" | "ptc" | "research" | "documentation";

/**
 * How the tool block is put in front of the model.
 *
 * `function` is JSON Schema in the `tools` array, which is what every model
 * here is trained on. `code` is DeepSeek Harness's programmatic tool calling:
 * the schemas are rendered as a typed SDK and the model writes one program
 * against it, so a sequence that would take five round trips takes one.
 *
 * **Only `function` is built.** The renderer is deliberately not, because the
 * generated SDK is itself prompt tokens and dsh's own documentation is blunt
 * that with few tools "the net savings may be negligible or negative". This
 * harness has thirteen. The gate for building it is a measurement, not a
 * preference: prompt tokens per turn, retained result tokens across a
 * session, latency, and error-recovery cost, all of which the cache canary in
 * `loop.ts` and the usage on `agent.turn_completed` already collect.
 *
 * The `ptc` preset therefore resolves to the same tools as `standard` today.
 * It exists so the decision has somewhere to land that is not a new call
 * site in every consumer.
 */
export type ToolPresentation = "function" | "code";

/** Backs the `subagents.tool_preset` column, which already exists. */
const MINIMAL: readonly string[] = ["read_file", "list_dir", "grep", "current_time"];

/**
 * Built while this module is evaluated, so a tool whose schema `strict: true`
 * would reject stops the server at boot.
 *
 * Each schema object is created exactly once and handed out by reference, so
 * two requests for the same preset send byte-identical bytes rather than
 * equal-looking ones.
 */
const SCHEMAS: ReadonlyMap<string, ToolSchema> = buildSchemas(ALL);

/** Exported so the ordering and strictness rules can be tested with fixtures. */
export function buildSchemas(tools: readonly AnyTool[]): ReadonlyMap<string, ToolSchema> {
  const schemas = new Map<string, ToolSchema>();
  for (const tool of tools) {
    if (schemas.has(tool.name)) {
      // Two tools under one name means the model's call is ambiguous and the
      // preset filters are silently wrong. It is a coding error, not a case.
      throw new Error(`duplicate tool name: ${tool.name}`);
    }
    schemas.set(
      tool.name,
      Object.freeze({
        type: "function",
        function: Object.freeze({
          name: tool.name,
          description: tool.description,
          parameters: toJsonSchema(tool.name, tool.inputSchema),
          strict: true,
        }),
      }) as ToolSchema,
    );
  }
  return schemas;
}

// Keyed by preset and gate together: a handful of entries, each holding the
// one frozen array that goes out for that combination.
const toolCache = new Map<string, readonly AnyTool[]>();
const schemaCache = new Map<string, readonly ToolSchema[]>();

const cacheKey = (preset: ToolPreset, options: RegistryOptions): string =>
  `${preset}:${options.allowHostShell ?? true}:${options.widgets ?? true}:${options.web ?? true}:${Boolean(options.coordination)}:${Boolean(options.subagents)}:${browserToolset(options)}:${Boolean(options.knowledge)}:${Boolean(options.codeIndex)}:${Boolean(options.database)}:${Boolean(options.images)}:${Boolean(options.skills)}:${Boolean(options.outputs)}:${Boolean(options.runs)}:${Boolean(options.evaluator)}:${Boolean(options.env)}:${options.role ?? ""}:${deferredGroups(options).map((group) => group.name).join()}`;

/**
 * Filters a tool list to a preset, in the list's own order.
 *
 * `filter` rather than anything that rebuilds the sequence: the order is the
 * cache key, so a preset that reordered would quietly cost the prefix.
 */
/**
 * Tools whose plugin can be withheld at deployment time.
 *
 * `bash` is the whole of the `shell` plugin, and until the container runtime
 * lands it is host RCE -- so production has to ask for it explicitly. The
 * gate is orthogonal to the presets: "standard" still means every tool the
 * deployment offers, and which tools those are is the server's decision.
 */
const HOST_SHELL: readonly string[] = ["bash"];

/**
 * Tools that exist only on the `research` preset.
 *
 * Filtered out of every other preset by name rather than by permission:
 * they are reads, and `readonly` would otherwise pick them up and offer a
 * browser agent to a turn that did not ask for one.
 */
const RESEARCH_ONLY: readonly string[] = ["research_search", "research_read", "research_browse"];

/** What the research tools stand in for, and so are left out beside them. */
const RESEARCH_REPLACES: readonly string[] = ["web_search", "web_fetch"];

/** The writes a research turn keeps: enough to save findings into the repository. */
const RESEARCH_WRITES: readonly string[] = ["write_file", "edit_file"];

/**
 * Tools that exist only on the `documentation` preset. By name, for the
 * reason `RESEARCH_ONLY` is: three of them are reads, and `readonly` would
 * otherwise offer a vision model and a LibreOffice to a turn that did not
 * ask for them.
 */
const DOCUMENTATION_ONLY: readonly string[] = [
  "doc_skill",
  "doc_read",
  "doc_inspect",
  "doc_edit",
  "doc_render",
  "doc_diagram",
  "doc_chart",
  "doc_check",
];

/** Everything a documentation turn has beside the read tools and its own. */
const DOCUMENTATION_WRITES: readonly string[] = ["write_file", "edit_file", "delete_file", "attach_upload", "image_generate"];

export type ToolGroupName = "browser" | "database" | "documents" | "coordination" | "runs";

/**
 * Tools a turn starts without (plan13 D.3): only the group's entry tools are
 * offered until one of them succeeds, so a turn that never needs the group
 * does not carry its schemas.
 *
 * An entry is whatever the instructions tell the model to reach for first, so
 * a guide never names a first step the model was not given. `show_widget` has
 * no row: it is a group of one, and so already its own entry.
 */
export interface ToolGroup {
  name: ToolGroupName;
  /** How the "now available" note names the tools. */
  label: string;
  entries: readonly string[];
  tools: readonly string[];
}

const TOOL_GROUPS: readonly ToolGroup[] = [
  { name: "browser", label: "browser", entries: [BROWSER_ENTRY], tools: BROWSER_TOOL_NAMES },
  // The catalog already lists the connections, so the schema is the first look.
  { name: "database", label: "database", entries: ["db_schema"], tools: DB_TOOL_NAMES },
  // `doc_read` too: a question about a document needs nothing else.
  { name: "documents", label: "document", entries: ["doc_skill", "doc_read"], tools: DOCUMENTATION_ONLY },
  // Starting a subagent and finding a session are separate ways in.
  {
    name: "coordination",
    label: "session",
    entries: ["ucch_agent", "ucch_sessions"],
    tools: coordinationTools.map((tool) => tool.name),
  },
  // The list first: the rest of a run's tools act on what it shows.
  { name: "runs", label: "run", entries: ["run_status"], tools: RUN_TOOLS },
];

/** The groups still at their entry tools. The browser's state is its own option. */
export function deferredGroups(options: Pick<RegistryOptions, "browser" | "deferred">): readonly ToolGroup[] {
  return TOOL_GROUPS.filter((group) =>
    group.name === "browser" ? browserToolset(options) === "entry" : options.deferred?.includes(group.name),
  );
}

/** `options` with one group's tools all offered. */
export function openGroup(options: RegistryOptions, name: ToolGroupName): RegistryOptions {
  if (name === "browser") return { ...options, browser: "full" };
  return { ...options, deferred: options.deferred?.filter((group) => group !== name) };
}

/**
 * The groups a turn starts without: those its thread has not used. Read from
 * the log, so a group once opened stays open and the tool block changes at
 * most once per group in a thread. A message from another session opens
 * coordination, since answering it takes `ucch_message`.
 */
export function unusedGroups(history: readonly DomainEvent[]): Exclude<ToolGroupName, "browser">[] {
  const unused: Exclude<ToolGroupName, "browser">[] = [];
  for (const { name, tools } of TOOL_GROUPS) {
    if (name === "browser") continue;
    const used = history.some((event) =>
      event.type === "agent.tool_use"
        ? // By suffix: another harness spells it `mcp__omp__db_query`.
          tools.some((tool) => event.name.endsWith(tool))
        : name === "coordination" && event.type === "user.message" && Boolean(event.agentMessageIds?.length),
    );
    if (!used) unused.push(name);
  }
  return unused;
}

export interface RegistryOptions {
  /**
   * Groups offered as their entry tools alone. Absent offers every tool,
   * which is what OMP's host tools need: nothing would open them there.
   * `runTurn` fills it in from the thread's history when it is absent.
   */
  deferred?: readonly Exclude<ToolGroupName, "browser">[];
  coordination?: ToolContext["coordination"];
  /**
   * The workspace's knowledge, bound by the server. Absent withholds the
   * knowledge tools. Their reads are on every preset but `minimal` --
   * Reviewer and Council look things up too -- and their writes on the
   * presets that write.
   */
  knowledge?: ToolContext["knowledge"];
  /**
   * The code index, bound by the server when the session's project has a
   * serving index. Absent withholds the `code_*` tools. All of them read,
   * and they are on every preset but `minimal`.
   */
  codeIndex?: ToolContext["codeIndex"];
  /**
   * The workspace's saved database connections, bound by the server.
   * Absent withholds the `db_*` tools; they are on every preset but
   * `minimal` (the server refuses writes in a read-only session).
   */
  database?: ToolContext["database"];
  subagents?: boolean;
  /**
   * Defaults to true, so the registry offers what the preset names unless
   * told otherwise. `apps/server` passes `shellPluginEnabled(config)`.
   */
  allowHostShell?: boolean;
  /**
   * Defaults to true. False withholds `show_widget`: the workspace has
   * turned interactive widgets off.
   */
  widgets?: boolean;
  /**
   * Defaults to true. False withholds every tool that reaches the web --
   * a knowledge-only turn answers from its knowledge bases alone.
   */
  web?: boolean;
  /**
   * Defaults to false: the browser tools need a browser behind them
   * (`ToolContext.browser`), which only the server can bind.
   *
   * "entry" offers `browser_open` alone, whose description says when a
   * browser is worth opening: a thread that has not used the browser does
   * not carry every browser schema on every request. "full" (or true)
   * offers them all, on every preset but `minimal`; `readonly` keeps the
   * reads. The loop moves a turn from "entry" to "full" once `browser_open`
   * succeeds, and the server starts a thread that has used it on "full".
   */
  browser?: boolean | BrowserToolset;
  /**
   * Image generation, bound by the server when it has an image model and
   * the session's owner a key to pay for it. Absent withholds
   * `image_generate`. Offered where the preset writes: `standard`, `ptc`
   * and `documentation` (a document's illustrations).
   */
  images?: ToolContext["images"];
  /**
   * The turn owner's skills, bound by the server when they have any
   * enabled. Absent withholds `use_skill`. A read, on every preset but
   * `minimal`.
   */
  skills?: ToolContext["skills"];
  /**
   * The project's environment variables, bound by the server when it has
   * any and a person can be asked. Absent withholds `env_*`. Only on the
   * presets that may change something.
   */
  env?: ToolContext["env"];
  /**
   * The hidden-output store (plan12), bound by the server where it has a
   * database. Absent withholds `output_search` and `output_read`, and the
   * loop then clamps large results as it always did -- headless runs and
   * tests are unchanged.
   *
   * On every preset, `minimal` included, unlike the knowledge reads: those
   * are an extra a preset may go without, while these are the only way back
   * to what the loop itself hid. Any preset can produce a large result
   * (`grep` is on `minimal`), and a handle the model cannot follow is a
   * marker that only says something is missing.
   */
  outputs?: OutputStore;
  /**
   * The turn is a run's (plan15 L2): the `run_*` tools are offered, on
   * every preset but `minimal` (`readonly` keeps `run_status`). They ride
   * `coordination`, which answers them, so they need it too.
   */
  runs?: boolean;
  /** An Orchestrator's tools, or a staff session's report (plan20). */
  role?: "orchestrator" | "staff" | null;
  /**
   * The turn is a run evaluator's (plan15 L5b): `run_feature_verdict` and
   * `run_evidence_command` are offered, on any preset but `minimal` (an
   * evaluator's is `readonly`). They ride `coordination` too.
   */
  evaluator?: boolean;
}

/** `RegistryOptions.browser`, with the old boolean read as "full". */
export function browserToolset(options: Pick<RegistryOptions, "browser">): BrowserToolset {
  return options.browser === true ? "full" : (options.browser ?? false);
}

const ENV_TOOLS: readonly string[] = ENV_TOOL_NAMES;

/** The browser tools, every one of them. */
const BROWSER: readonly string[] = BROWSER_TOOL_NAMES;

/** Tools withheld when the web is off: search, fetch, and research's own. */
const WEB_TOOLS: readonly string[] = ["web_search", "web_fetch", ...RESEARCH_ONLY];

/** Tools withheld when widgets are off. */
const WIDGET_TOOLS: readonly string[] = ["show_widget"];

export function selectPreset(
  tools: readonly AnyTool[],
  preset: ToolPreset,
  options: RegistryOptions = {},
): readonly AnyTool[] {
  const allowHostShell = options.allowHostShell ?? true;
  const widgets = options.widgets ?? true;
  const web = options.web ?? true;
  const deferred = deferredGroups(options);
  return Object.freeze(
    tools.filter((tool) => {
      if (deferred.some((group) => group.tools.includes(tool.name) && !group.entries.includes(tool.name))) return false;
      if (ORCHESTRATOR_ONLY.includes(tool.name)) return options.role === "orchestrator" && Boolean(options.coordination);
      if (STAFF_ONLY.includes(tool.name)) return options.role === "staff" && Boolean(options.coordination);
      if (tool.name.startsWith("ucch_")) {
        if (!options.coordination || (tool.name === "ucch_agent" && !options.subagents)) return false;
        // Read-only about files; messages are how it works.
        if (options.role === "orchestrator" && tool.name === "ucch_message") return true;
        return preset !== "readonly" && preset !== "minimal" || tool.permission === "read";
      }
      if (KNOWLEDGE_TOOL_NAMES.includes(tool.name)) {
        if (!options.knowledge || preset === "minimal") return false;
        if (!(KNOWLEDGE_WRITE_TOOLS as readonly string[]).includes(tool.name)) return true;
        return preset === "standard" || preset === "ptc" || preset === "documentation";
      }
      if (OUTPUT_TOOL_NAMES.includes(tool.name)) return Boolean(options.outputs);
      if (EVALUATOR_TOOLS.includes(tool.name)) return Boolean(options.evaluator && options.coordination) && preset !== "minimal";
      if (RUN_TOOLS.includes(tool.name)) {
        if (!options.runs || !options.coordination || preset === "minimal") return false;
        return preset !== "readonly" || tool.permission === "read";
      }
      if (CODE_INDEX_TOOL_NAMES.includes(tool.name)) return Boolean(options.codeIndex) && preset !== "minimal";
      if (DB_TOOL_NAMES.includes(tool.name)) return Boolean(options.database) && preset !== "minimal";
      if (ENV_TOOLS.includes(tool.name)) return Boolean(options.env) && (preset === "standard" || preset === "ptc" || preset === "documentation");
      // A read that only the person's own instructions answer: every preset but `minimal`.
      if (tool.name === useSkill.name) return Boolean(options.skills) && preset !== "minimal";
      if (tool.name === imageGenerate.name) {
        return Boolean(options.images) && (preset === "standard" || preset === "ptc" || preset === "documentation");
      }
      if (!allowHostShell && HOST_SHELL.includes(tool.name)) return false;
      if (!widgets && WIDGET_TOOLS.includes(tool.name)) return false;
      if (!web && WEB_TOOLS.includes(tool.name)) return false;
      if (tool.name === videoReadTool.name && (!browserToolset(options) || !web || preset === "minimal")) return false;
      if (BROWSER.includes(tool.name)) {
        if (!browserToolset(options) || preset === "minimal") return false;
        // Research drives pages as well as reading them; nothing else
        // beyond reads, except where the preset already allows it.
        if (preset === "research" && tool.name === "browser_act") return true;
      }
      if (preset !== "research" && RESEARCH_ONLY.includes(tool.name)) return false;
      if (preset !== "documentation" && DOCUMENTATION_ONLY.includes(tool.name)) return false;
      switch (preset) {
        case "documentation":
          return (
            DOCUMENTATION_ONLY.includes(tool.name) ||
            DOCUMENTATION_WRITES.includes(tool.name) ||
            tool.permission === "read"
          );
        case "research":
          if (RESEARCH_REPLACES.includes(tool.name)) return false;
          return tool.permission === "read" || RESEARCH_WRITES.includes(tool.name);
        case "standard":
        // Same capability set; only the presentation is meant to differ, and
        // that renderer is not built. See `ToolPresentation`.
        case "ptc":
          return true;
        case "readonly":
          return tool.permission === "read";
        case "minimal":
          return MINIMAL.includes(tool.name);
      }
    }),
  );
}

/** The preset's members, in `ALL`'s order. */
export function toolsFor(preset: ToolPreset, options: RegistryOptions = {}): readonly AnyTool[] {
  const key = cacheKey(preset, options);
  const cached = toolCache.get(key);
  if (cached) return cached;

  const tools = selectPreset(ALL, preset, options);
  toolCache.set(key, tools);
  return tools;
}

/** The same frozen array every time, which is what keeps the cache warm. */
export function schemasFor(
  preset: ToolPreset,
  options: RegistryOptions = {},
): readonly ToolSchema[] {
  const key = cacheKey(preset, options);
  const cached = schemaCache.get(key);
  if (cached) return cached;

  const schemas = Object.freeze(toolsFor(preset, options).map((tool) => entrySchema(tool.name, preset, options)));
  schemaCache.set(key, schemas);
  return schemas;
}

/** A tool's schema; an entry tool's also names what calling it unlocks. */
function entrySchema(name: string, preset: ToolPreset, options: RegistryOptions): ToolSchema {
  const schema = SCHEMAS.get(name)!;
  const group = deferredGroups(options).find((candidate) => candidate.entries.includes(name));
  // `browser_open` describes the rest of its group itself.
  if (!group || group.name === "browser") return schema;
  const locked = toolsFor(preset, openGroup(options, group.name))
    .map((tool) => tool.name)
    .filter((tool) => group.tools.includes(tool) && !group.entries.includes(tool));
  if (locked.length === 0) return schema;
  return Object.freeze({
    ...schema,
    function: Object.freeze({
      ...schema.function,
      description: `${schema.function.description} Once it succeeds you also get: ${locked.join(", ")}.`,
    }),
  });
}

const namedCache = new Map<string, { tools: readonly AnyTool[]; schemas: readonly ToolSchema[] }>();

/**
 * A fixed set of the registry's tools, by name, in place of a preset: for a
 * turn whose executor is not a project -- the Terminal section's agent,
 * working on an SSH host, gets the shell and the file tools and nothing that
 * assumes a workspace. Frozen and cached like a preset's, so the tool block
 * stays byte-identical across requests. Unknown names are ignored.
 */
export function namedToolset(names: readonly string[]): { tools: readonly AnyTool[]; schemas: readonly ToolSchema[] } {
  const key = names.join("\0");
  const cached = namedCache.get(key);
  if (cached) return cached;
  const tools = Object.freeze(ALL.filter((tool) => names.includes(tool.name)));
  const entry = { tools, schemas: Object.freeze(tools.map((tool) => SCHEMAS.get(tool.name)!)) };
  namedCache.set(key, entry);
  return entry;
}

/** Looks a tool up by the name the model used. */
export function toolByName(
  preset: ToolPreset,
  name: string,
  options: RegistryOptions = {},
): AnyTool | undefined {
  return toolsFor(preset, options).find((tool) => tool.name === name);
}

/**
 * The tools an OMP turn is offered as host tools (solution §3.7): the ones
 * OMP has nothing of its own for. Its own `read`, `write`, `edit`, `glob`,
 * `grep` and `bash` stand in for the file, search and shell tools, so
 * those are never offered twice.
 */
const HOST_TOOLS: readonly string[] = [
  "current_time",
  "attach_upload",
  "show_widget",
  ...RESEARCH_ONLY,
  ...DOCUMENTATION_ONLY,
  // OMP has a browser of its own; UCCH keeps it off so every agent shares
  // one Chromium, one set of sessions and one live view.
  ...BROWSER,
  // Nothing of OMP's reaches the workspace's notes or Resources.
  ...KNOWLEDGE_TOOL_NAMES,
  // Nor the server's code index.
  ...CODE_INDEX_TOOL_NAMES,
  // Nor the workspace's databases: the server holds their credentials.
  ...DB_TOOL_NAMES,
  // Nor its environment variables: the server holds the values.
  ...ENV_TOOLS,
  // OMP's own generate_image is denied (omp-overlay.ts): one image path,
  // one folder, one card in the chat.
  "image_generate",
];

/** What a preset hands OMP to take over: research writes nothing. */
const HOST_PRESET_DENIED: Partial<Record<ToolPreset, readonly string[]>> = {
  research: ["attach_upload"],
};

/**
 * A preset's host tools, in `ALL`'s order: each one a member of the
 * preset, so `toolByName(preset, name)` -- and with it `runTool` -- finds
 * every one, and a host call can never reach a tool the preset lacks.
 */
export function hostToolsFor(preset: ToolPreset, options: RegistryOptions = {}): readonly AnyTool[] {
  const denied = HOST_PRESET_DENIED[preset] ?? [];
  return toolsFor(preset, options).filter((tool) => (HOST_TOOLS.includes(tool.name) || tool.name.startsWith("ucch_")) && !denied.includes(tool.name));
}

/** A host tool as OMP's `set_host_tools` takes it. */
export interface HostToolSchema {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** `hostToolsFor`, with the same JSON Schema a native turn sends for each. */
export function hostToolSchemas(preset: ToolPreset, options: RegistryOptions = {}): HostToolSchema[] {
  return hostToolsFor(preset, options).map((tool) => {
    const schema = SCHEMAS.get(tool.name)!;
    return {
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: schema.function.parameters,
    };
  });
}
