import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { routeOfAny } from "@ucch/workspace-fs";

const run = promisify(execFile);
const idleMs = 600_000;
const source = /\.[cm]?[jt]sx?$/i;
type Shadow = { dir: string; tree: string };
type Finding = { file: string; line: number; message: string };
type Sources = Map<string, string | undefined>;

// The server image ships the JS compiler alongside typescript-language-server.
// TS 7's native tsc has no createLanguageService. Never load code from the checkout.
interface Diagnostic {
  start?: number;
  code: number;
  messageText: unknown;
}
interface Service {
  getSyntacticDiagnostics(file: string): Diagnostic[];
  getSemanticDiagnostics(file: string): Diagnostic[];
  dispose(): void;
}
interface Compiler {
  sys: {
    readDirectory(root: string, extensions?: string[], excludes?: string[], includes?: string[], depth?: number): string[];
  };
  getDefaultLibFilePath(options: object): string;
  ScriptSnapshot: { fromString(text: string): unknown };
  createLanguageService(host: object): Service;
  flattenDiagnosticMessageText(text: unknown, newline: string): string;
  readConfigFile(path: string, read: (path: string) => string | undefined): { config: object };
  parseJsonConfigFileContent(config: object, host: object, root: string): { options: object; fileNames: string[] };
  preProcessFile(text: string): { importedFiles: { fileName: string }[] };
  resolveModuleName(name: string, file: string, options: object, host: object): { resolvedModule?: { resolvedFileName: string } };
}

function compiler(): Compiler | undefined {
  const load = createRequire(import.meta.url);
  for (const id of ["typescript", "/usr/local/lib/node_modules/typescript", "/usr/lib/node_modules/typescript"]) {
    try {
      const ts = load(id) as Compiler;
      if (typeof ts.createLanguageService === "function") return ts;
    } catch { /* Optional on development hosts. */ }
  }
}

function inside(root: string, path: string) {
  return path === root || path.startsWith(root + sep);
}

function read(path: string, root?: string) {
  try {
    if (root && !inside(root, realpathSync(path))) return undefined;
    const stat = statSync(path);
    if (stat.isFile() && stat.size <= 4_194_304) return readFileSync(path, "utf8");
  } catch { /* Missing module candidate. */ }
}

class Checker {
  private files: Sources = new Map();
  private versions = new Map<string, number>();
  private readonly service: Service;
  private readonly options: { allowJs?: boolean; noEmit: boolean; skipLibCheck: boolean };
  private readonly host;
  readonly roots: string[];

  constructor(private readonly ts: Compiler, root: string, dir: string) {
    const lib = dirname(ts.getDefaultLibFilePath({}));
    const allowed = (path: string) => {
      if (!inside(root, path) && !inside(lib, path)) return false;
      try {
        const real = realpathSync(path);
        return inside(root, real) || inside(lib, real);
      } catch { return false; }
    };
    const readFile = (path: string) => this.files.has(path) ? this.files.get(path) : allowed(path) ? read(path) : undefined;
    this.host = {
      useCaseSensitiveFileNames: true,
      fileExists: (path: string) => this.files.has(path) ? this.files.get(path) !== undefined : allowed(path) && statSync(path).isFile(),
      directoryExists: (path: string) => allowed(path) && statSync(path).isDirectory(),
      readFile,
      readDirectory: (path: string, exts?: string[], excludes?: string[], includes?: string[], depth?: number) =>
        allowed(path) ? ts.sys.readDirectory(path, exts, excludes, includes, depth).filter(allowed) : [],
    };
    const config = join(dir, "tsconfig.json");
    const raw = readFile(config) ? ts.readConfigFile(config, readFile).config : {
      compilerOptions: { strict: true, target: "esnext", module: "nodenext", allowJs: true, jsx: "preserve" },
    };
    const parsed = ts.parseJsonConfigFileContent(raw, this.host, dir);
    this.roots = parsed.fileNames.filter(file => source.test(file) && !file.includes("/node_modules/"));
    this.options = { ...parsed.options, noEmit: true, skipLibCheck: true };
    this.service = ts.createLanguageService({
      ...this.host,
      useCaseSensitiveFileNames: () => true,
      getCompilationSettings: () => this.options,
      getCurrentDirectory: () => dir,
      getDefaultLibFileName: () => ts.getDefaultLibFilePath(this.options),
      getScriptFileNames: () => [...this.files.keys()].filter(file => this.files.get(file) !== undefined),
      getScriptVersion: (file: string) => String(this.versions.get(file) ?? 0),
      getScriptSnapshot: (file: string) => {
        const text = readFile(file);
        return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
      },
    });
  }

  dispose() { this.service.dispose(); }

  check(files: Sources, edits: Set<string>, targets: Set<string>) {
    for (const [file, text] of files) {
      if (this.files.get(file) !== text) this.versions.set(file, (this.versions.get(file) ?? 0) + 1);
    }
    this.files = files;
    for (const [file, text] of files) {
      if (!text || targets.has(file)) continue;
      for (const item of this.ts.preProcessFile(text).importedFiles) {
        const dep = this.ts.resolveModuleName(item.fileName, file, this.options, this.host).resolvedModule;
        if (dep && edits.has(dep.resolvedFileName)) {
          targets.add(file);
          break;
        }
      }
    }
    const results: Finding[] = [];
    for (const file of targets) {
      const text = files.get(file);
      if (text === undefined) continue;
      if (!this.options.allowJs && /\.[cm]?jsx?$/i.test(file)) continue;
      const issues = [...this.service.getSyntacticDiagnostics(file), ...this.service.getSemanticDiagnostics(file)];
      for (const issue of issues) results.push({
        file, line: text.slice(0, issue.start ?? 0).split("\n").length,
        message: `TS${issue.code} ${this.ts.flattenDiagnosticMessageText(issue.messageText, " ")}`,
      });
    }
    return results;
  }
}

interface LintIssue {
  filename: string;
  code?: string;
  message: string;
  labels?: { span: { line: number } }[];
}

// Lint isolated copies so neither a JS config nor a plugin from a workspace runs on the server.
async function lint(before: Sources, after: Sources, targets: Set<string>) {
  const cwd = await mkdtemp(join(tmpdir(), "edit-lint-"));
  try {
    const names = new Map<string, { file: string; findings: Finding[] }>();
    const old: Finding[] = [], current: Finding[] = [];
    await writeFile(join(cwd, "config.json"), "{}");
    for (const file of targets) {
      for (const [files, findings] of [[before, old], [after, current]] as const) {
        const text = files.get(file);
        if (text === undefined) continue;
        const name = String(names.size) + file.match(source)![0];
        names.set(name, { file, findings });
        await writeFile(join(cwd, name), text);
      }
    }
    if (!names.size) return { old, current };
    const bin = resolve(import.meta.dirname, "../../../node_modules/.bin/oxlint");
    const { stdout } = await run(existsSync(bin) ? bin : "oxlint",
      ["-c", "config.json", "-f", "json", "--no-ignore", ...names.keys()], { cwd, timeout: 5000, maxBuffer: 2_000_000 })
      .catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
    const report = JSON.parse(stdout) as { diagnostics: LintIssue[] };
    for (const issue of report.diagnostics) {
      const entry = names.get(issue.filename);
      if (entry) entry.findings.push({ file: entry.file, line: issue.labels?.[0]?.span.line ?? 1,
        message: [issue.code, issue.message].filter(Boolean).join(" ") });
    }
    return { old, current };
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

function format(root: string, old: Finding[], current: Finding[]) {
  // Count duplicates, ignoring line shifts caused by insertions above an existing error.
  const counts = new Map<string, number>();
  const key = (issue: Finding) => issue.file + "\0" + issue.message;
  for (const issue of old) counts.set(key(issue), (counts.get(key(issue)) ?? 0) + 1);
  const lines: string[] = [];
  for (const issue of current) {
    const count = counts.get(key(issue)) ?? 0;
    if (count) { counts.set(key(issue), count - 1); continue; }
    const line = `${relative(root, issue.file)}:${issue.line}: ${issue.message}`.replace(/[\r\n]+/g, " ");
    if (Buffer.byteLength([...lines, line].join("\n")) > 2048) {
      if (!lines.length) lines.push(Buffer.from(line).subarray(0, 2045).toString().replace(/�$/, "") + "…");
      break;
    }
    lines.push(line);
    if (lines.length === 10) break;
  }
  return lines.join("\n");
}

class Workspace {
  private checkers = new Map<string, Checker>();
  private previous: Sources = new Map();
  private tree?: string;
  private pending = new Set<string>();
  private timer?: NodeJS.Timeout;
  private queue = Promise.resolve();
  private listeners: ((text: string) => void)[] = [];
  private shadow?: Shadow;

  constructor(private readonly root: string) {}

  enqueue(paths: string[], shadow?: Shadow) {
    clearTimeout(this.timer);
    if (this.pending.size && this.shadow?.tree !== shadow?.tree) this.flush();
    this.shadow = shadow;
    for (const path of paths) this.pending.add(path);
    this.timer = setTimeout(() => this.flush(), 300);
    return new Promise<string>(done => this.listeners.push(done));
  }

  private flush() {
    const edits = this.pending, listeners = this.listeners, shadow = this.shadow;
    clearTimeout(this.timer);
    this.pending = new Set();
    this.listeners = [];
    const queued = this.queue.then(async () => {
      const result = await this.inspect(edits, shadow).catch(() => "");
      for (const done of listeners) done(result);
      if (this.queue === queued && !this.pending.size) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          for (const checker of this.checkers.values()) checker.dispose();
          workspaces.delete(this.root);
        }, idleMs).unref();
      }
    });
    this.queue = queued;
  }

  private async inspect(edits: Set<string>, shadow?: Shadow) {
    if (this.tree !== shadow?.tree) {
      this.previous.clear();
      this.tree = shadow?.tree;
    }
    const groups = new Map<string, Set<string>>();
    for (const file of edits) {
      let dir = dirname(file);
      while (dir !== this.root && !existsSync(join(dir, "tsconfig.json"))) dir = dirname(dir);
      const group = groups.get(dir) ?? new Set<string>();
      group.add(file);
      groups.set(dir, group);
    }
    const old: Finding[] = [], current: Finding[] = [];
    for (const [dir, group] of groups) {
      const after: Sources = new Map();
      let checker = this.checkers.get(dir);
      const ts = compiler();
      try {
        if (!checker && ts) {
          checker = new Checker(ts, this.root, dir);
          this.checkers.set(dir, checker);
        }
        for (const file of checker?.roots ?? []) after.set(file, read(file, this.root));
      } catch { checker = undefined; }
      for (const file of group) {
        if (!after.has(file)) after.set(file, read(file, this.root));
        if (checker && !checker.roots.includes(file)) checker.roots.push(file);
      }
      const before = new Map(after);
      for (const file of group) {
        if (this.previous.has(file)) before.set(file, this.previous.get(file));
        else if (shadow) {
          const path = relative(this.root, file);
          const blob = await run("git", ["--git-dir", shadow.dir, "show", `${shadow.tree}:${path}`],
            { timeout: 3000, maxBuffer: 4_194_304 }).then(({ stdout }) => stdout, () => undefined);
          before.set(file, blob);
        }
        this.previous.set(file, after.get(file));
      }
      const targets = new Set(group);
      if (checker) {
        try {
          const baseline = checker.check(before, group, targets);
          const findings = checker.check(after, group, targets);
          old.push(...baseline);
          current.push(...findings);
        } catch {
          checker.dispose();
          this.checkers.delete(dir);
        }
      }
      const errors = await lint(before, after, targets).catch(() => undefined);
      if (errors) {
        old.push(...errors.old);
        current.push(...errors.current);
      }
    }
    return format(this.root, old, current);
  }
}

const workspaces = new Map<string, Workspace>();

/** Supply the turn's shadow for first-edit coverage. Without one, the first call
 * for a file seeds its baseline. Concurrent callers share the same report. */
export async function diagnose(workspace: string, paths: string[], shadow?: Shadow): Promise<string> {
  try {
    if (await routeOfAny([workspace])) return "";
    const root = realpathSync(workspace);
    const files = paths.map(path => resolve(root, path)).filter(file => {
      if (!inside(root, file) || !source.test(file) || file.includes("/node_modules/")) return false;
      try { return realpathSync(file) === file && statSync(file).isFile(); } catch { return false; }
    });
    if (!files.length) return "";
    const service = workspaces.get(root) ?? new Workspace(root);
    workspaces.set(root, service);
    return await service.enqueue(files, shadow);
  } catch { return ""; }
}
