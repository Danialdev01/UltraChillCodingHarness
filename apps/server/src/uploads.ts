import { randomUUID } from "node:crypto";
import type { ReadStream } from "node:fs";
import { Readable } from "node:stream";
import { parseRange, streamRange, type ByteRange } from "./http-range.js";
import { constants, lstat as routedLstat, realpath as routedRealpath } from "@ucch/workspace-fs/fs";

/** Confinement looks where the files are: on the workspace's node when it has one (plan10 C6). */
const ROUTED_FS = { realpath: (path: string) => routedRealpath(path), lstat: (path: string) => routedLstat(path) };
import {
  access,
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "@ucch/workspace-fs/fs";
import { dirname, extname, join, resolve } from "node:path";
import {
  UnknownUploadError,
  UploadConflictError,
  type AttachedUpload,
  type StagedUpload,
  type UploadExtract,
  type UploadStaging,
} from "@ucch/agent";
import { assertRealpathInside } from "@ucch/agent";
import { ATTACHMENTS_DIR, LEGACY_ATTACHMENTS_DIRS, SESSION_DIR, SESSION_DIR_GITIGNORE, attachmentPaths } from "@ucch/protocol/plain";
import { canRenderFirstPage, estimateTokens, extractDocument, renderFirstPage, type ExtractOptions } from "./extract.js";
import { PathError, type WorkspaceFiles } from "./files.js";

export interface UploadChange {
  projectId: string;
  uploadId: string;
  change: "attached" | "deleted";
  path?: string;
}

/**
 * Where attachments live before they are part of a project.
 *
 * Staging is a sibling of the project directories, never a child of one:
 * `WORKSPACE_ROOT/.uploads/{projectId}/` against `WORKSPACE_ROOT/{projectId}/`.
 * That placement is the whole security argument. A project id is a UUID, so
 * `.uploads` can never collide with one, and because staging sits outside
 * every workspace root, neither `HostExecutor.resolve` nor `WorkspaceFiles`
 * can reach it -- the agent's `bash`, the file tools, and the browser's file
 * panel are all confined to `WORKSPACE_ROOT/{projectId}`, and none of them
 * can see a staged file until something moves it in on purpose.
 *
 * Each upload is two files: the bytes as `{id}` and the metadata as
 * `{id}.json`. The uploader's filename is therefore never used as a path on
 * the way in -- it is data inside the JSON, so a name like `../../etc/passwd`
 * or a 4 KB unicode monster is a string in a field rather than something the
 * filesystem has to be defended from. It only becomes a path when someone
 * attaches it, and that path goes through `WorkspaceFiles.resolve` like
 * every other write.
 */
export class UploadStore implements UploadStaging {
  readonly #root: string;

  constructor(
    workspaceRoot: string,
    private readonly files: WorkspaceFiles,
    private readonly limits: { maxBytes: number; ttlMs: number },
    /**
     * A staged file left staging -- placed or thrown away -- however it was
     * asked for: the chat, the attach route, the agent's `attach_upload`.
     * Other tabs drop the chip that still names it.
     */
    private readonly onChange?: (change: UploadChange) => void,
  ) {
    this.#root = resolve(workspaceRoot, ".uploads");
  }

  /**
   * Sweeps expired staging on an interval.
   *
   * `unref` so it never holds the process open, matching the session
   * sweeper. Returns the timer so a test can stop it.
   */
  startSweeper(everyMs = 15 * 60_000, onError: (e: unknown) => void = () => {}): NodeJS.Timeout {
    const timer = setInterval(() => void this.sweep().catch(onError), everyMs);
    timer.unref();
    return timer;
  }

  /**
   * Accepts bytes into staging and returns what the composer should show.
   *
   * Documents are read as they arrive (`extract.ts`): the text is kept beside
   * the bytes as `{id}.txt` and summarised on the record, so the composer can
   * inline it and the turn can write it into the workspace. A scanned PDF's
   * first pages are staged as pictures of their own, for a model that can
   * see. Reading never fails the upload -- a file it cannot read is still a
   * file, offered by id and by path.
   */
  async stage(
    projectId: string,
    name: string,
    contentType: string,
    bytes: Buffer,
    options: { sourceUrl?: string; extract?: ExtractOptions | false } = {},
  ): Promise<StagedUpload> {
    if (bytes.length === 0) throw new PathError("the file is empty");
    if (bytes.length > this.limits.maxBytes) {
      throw new PathError(
        `the file is larger than the ${Math.round(this.limits.maxBytes / (1024 * 1024))} MB upload limit`,
      );
    }

    const directory = this.#directory(projectId);
    await mkdir(directory, { recursive: true });

    const upload: StagedUpload = {
      id: randomUUID(),
      // Trimmed to the last segment and bounded, because this is what a
      // default destination path is later built from. Not trusted as a path
      // even so -- `attach` resolves whatever it is given through the
      // workspace's own rules.
      name: safeName(name),
      size: bytes.length,
      contentType: contentType.slice(0, 255) || "application/octet-stream",
      stagedAt: new Date().toISOString(),
      ...(options.sourceUrl ? { sourceUrl: options.sourceUrl.slice(0, 2048) } : {}),
    };

    await writeFile(resolve(directory, upload.id), bytes);
    if (options.extract !== false) {
      const extract = await this.#extract(projectId, directory, upload, bytes, options.extract ?? {});
      if (extract) upload.extract = extract;
    }
    await writeFile(resolve(directory, `${upload.id}.json`), JSON.stringify(upload), "utf8");
    return upload;
  }

  async #extract(
    projectId: string,
    directory: string,
    upload: StagedUpload,
    bytes: Buffer,
    options: ExtractOptions,
  ): Promise<UploadExtract | null> {
    const found = await extractDocument(upload.name, upload.contentType, bytes, options).catch(() => null);
    if (!found) return null;
    if (found.text) await writeFile(resolve(directory, `${upload.id}.txt`), found.text, "utf8");

    const pageImages: NonNullable<UploadExtract["pageImages"]> = [];
    const stem = upload.name.replace(/\.[^.]+$/, "");
    for (const [i, png] of (found.pageImages ?? []).entries()) {
      const page = await this.stage(projectId, `${stem}-page-${i + 1}.png`, "image/png", png, { extract: false });
      pageImages.push({ id: page.id, name: page.name, type: page.contentType });
    }

    return {
      kind: found.kind,
      summary: found.summary,
      chars: found.text.length,
      tokens: estimateTokens(found.text),
      truncated: found.truncated,
      ...(found.warning ? { warning: found.warning } : {}),
      ...(pageImages.length ? { pageImages } : {}),
    };
  }

  /**
   * A picture's description by a vision model (`describe-image.ts`), kept
   * beside it so each one is described once however many turns read it.
   */
  async readDescription(projectId: string, uploadId: string): Promise<string | null> {
    if (!isId(uploadId)) return null;
    return readFile(resolve(this.#directory(projectId), `${uploadId}.description.txt`), "utf8").catch(() => null);
  }

  /** Thumbnails being drawn, so a chat asking twice at once draws once. */
  readonly #thumbnails = new Map<string, Promise<Buffer | null>>();

  /**
   * The first page of a staged PDF or Word file as a small PNG, for the
   * chat's preview tile. Drawn once (`renderFirstPage`) and kept beside the
   * upload as `<id>.thumb.png`; it goes when the upload does. Null when the
   * upload is gone or the file cannot be drawn.
   */
  async thumbnail(projectId: string, uploadId: string): Promise<Buffer | null> {
    if (!isId(uploadId)) return null;
    const directory = this.#directory(projectId);
    const cached = resolve(directory, `${uploadId}.thumb.png`);
    const hit = await readFile(cached).catch(() => null);
    if (hit) return hit;
    const key = `${projectId}/${uploadId}`;
    let pending = this.#thumbnails.get(key);
    if (!pending) {
      pending = (async () => {
        const upload = await this.find(projectId, uploadId);
        if (!upload || !canRenderFirstPage(upload.name)) return null;
        const bytes = await readFile(resolve(directory, uploadId)).catch(() => null);
        if (!bytes) return null;
        const png = await renderFirstPage(upload.name, bytes);
        if (png) await writeFile(cached, png).catch(() => {});
        return png;
      })().finally(() => this.#thumbnails.delete(key));
      this.#thumbnails.set(key, pending);
    }
    return pending;
  }

  async saveDescription(projectId: string, uploadId: string, text: string): Promise<void> {
    if (!isId(uploadId) || !(await this.find(projectId, uploadId))) return;
    await writeFile(resolve(this.#directory(projectId), `${uploadId}.description.txt`), text, "utf8");
  }

  /**
   * The text read out of a staged file, or null when there is none.
   */
  async readText(projectId: string, uploadId: string): Promise<string | null> {
    if (!isId(uploadId)) return null;
    try {
      return await readFile(resolve(this.#directory(projectId), `${uploadId}.txt`), "utf8");
    } catch {
      return null;
    }
  }

  /**
   * Copies a staged file -- and the text read out of it -- into a workspace's
   * `.agent/session/attachments/` folder, where every harness can read it with its own
   * tools: the native loop's `read_file`, Claude Code's `Read`, Codex's
   * shell, OMP's `read`. The upload stays staged, so `attach_upload` can still
   * place it in the project proper.
   *
   * The folder ignores itself (a `.gitignore` of `*`), so nothing in it
   * reaches `git status`. A repository that ships its own `.agent/session/attachments` as a
   * symlink or a file is left alone: following it could write outside the
   * workspace. Copies older than a week are pruned on the way, so the folder
   * does not grow without end.
   *
   * Returns the workspace-relative paths written, or null when the upload is
   * gone or the folder is not the harness's to write.
   */
  async materialize(
    projectId: string,
    uploadId: string,
    root: string,
  ): Promise<{ file: string; text: string | null } | null> {
    const upload = await this.find(projectId, uploadId);
    if (!upload) return null;

    const folder = join(root, ATTACHMENTS_DIR);
    // `.agent` and `.agent/session` must be real folders in the workspace, not links out of it.
    for (const dir of [dirname(join(root, SESSION_DIR)), join(root, SESSION_DIR)]) {
      const info = await lstat(dir).catch(() => null);
      if (info && !info.isDirectory()) return null;
    }
    await ignoreSessionDir(root);
    await moveLegacyAttachments(root, folder);
    const existing = await lstat(folder).catch(() => null);
    if (existing && !existing.isDirectory()) return null;
    if (!existing) {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, ".gitignore"), `${ATTACHMENTS_GITIGNORE_MARK}\n*\n`, "utf8");
    } else {
      await pruneOld(folder);
    }
    await assertRealpathInside(root, folder, () => new PathError("path escapes the workspace"), ROUTED_FS);

    const paths = attachmentPaths(upload.id, upload.name);
    const file = join(root, paths.file);
    const text = join(root, paths.text);
    await mkdir(dirname(file), { recursive: true });
    await assertRealpathInside(root, dirname(file), () => new PathError("path escapes the workspace"), ROUTED_FS);

    // A checkout can hold a symlink at the very path a copy goes to, and
    // `copyFile` would follow it out of the workspace. Never write through one.
    for (const path of [file, text]) {
      if ((await lstat(path).catch(() => null))?.isSymbolicLink()) await unlink(path);
    }

    const directory = this.#directory(projectId);
    const placed = await stat(file).catch(() => null);
    if (!placed || placed.size !== upload.size) await placeShared(resolve(directory, upload.id), file);
    else await utimes(dirname(file), new Date(), new Date()).catch(() => {});

    // A plain-text file is its own text; a second copy would only be noise.
    let wroteText = false;
    if (upload.extract && upload.extract.chars > 0 && upload.extract.kind !== "text") {
      const hasText = await stat(text).catch(() => null);
      if (!hasText) {
        try {
          await placeShared(resolve(directory, `${upload.id}.txt`), text);
          wroteText = true;
        } catch {
          // No sidecar is no text: the original is still there to read.
        }
      } else wroteText = true;
    }
    return { file: paths.file, text: wroteText ? paths.text : null };
  }

  async list(projectId: string): Promise<StagedUpload[]> {
    const directory = this.#directory(projectId);
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch {
      return []; // Nothing staged for this project, which is the usual case.
    }

    const uploads: StagedUpload[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const upload = await this.#read(directory, entry.slice(0, -".json".length));
      if (upload) uploads.push(upload);
    }
    // By time, then by id: `readdir` order is the filesystem's business, and
    // two files picked in one gesture share a millisecond, so the timestamp
    // alone leaves their order to whatever the directory happens to return.
    // Arbitrary but deterministic beats different on every call.
    return uploads.sort(
      (a, b) => a.stagedAt.localeCompare(b.stagedAt) || a.id.localeCompare(b.id),
    );
  }

  async find(projectId: string, uploadId: string): Promise<StagedUpload | null> {
    if (!isId(uploadId)) return null;
    return this.#read(this.#directory(projectId), uploadId);
  }

  /**
   * Moves a staged file into the project workspace.
   *
   * `rename` first because it is atomic and does not copy the bytes; it fails
   * with EXDEV when staging and the workspace are on different filesystems,
   * which is ordinary in a container where one is a bind mount, so the copy
   * is a fallback rather than an error path.
   *
   * The metadata is removed last. If the process dies between the two, the
   * file is in the workspace and staging holds a record pointing at bytes
   * that are gone -- `#read` treats that as expired and drops it, which is
   * the harmless direction to fail in. The other order would lose the file.
   */
  async attach(projectId: string, uploadId: string, path: string): Promise<AttachedUpload> {
    const upload = await this.find(projectId, uploadId);
    if (!upload) throw new UnknownUploadError(`no staged upload ${uploadId}`);

    const directory = this.#directory(projectId);
    const source = resolve(directory, upload.id);

    // Through the same resolver the editor and the agent's tools use, so an
    // attachment cannot be placed anywhere they could not have written. A
    // PathError from here reaches the route as a 400 and the model as a
    // message it can correct.
    const destination = this.files.resolve(projectId, path || upload.name);
    if (destination === this.files.root(projectId)) {
      throw new PathError("a destination filename is required");
    }
    // A cloned repository can ship `assets -> /etc`; the move must not follow it.
    await assertRealpathInside(
      this.files.root(projectId),
      destination,
      () => new PathError("path escapes the workspace"),
      ROUTED_FS,
    );
    if (await exists(destination)) {
      throw new UploadConflictError(`${path} already exists`);
    }

    await mkdir(dirname(destination), { recursive: true });
    try {
      await rename(source, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      await copyFile(source, destination);
      await unlink(source);
    }
    await rm(resolve(directory, `${upload.id}.json`), { force: true });
    await rm(resolve(directory, `${upload.id}.txt`), { force: true });
    await rm(resolve(directory, `${upload.id}.description.txt`), { force: true });

    const relative = destination.slice(this.files.root(projectId).length + 1);
    this.onChange?.({ projectId, uploadId, change: "attached", path: relative });
    return { path: relative, size: upload.size };
  }

  /**
   * Brings a staged file into `projectId`'s staging, under the same id, from
   * the first of `from` that holds it. Kept past the sweep, like `retain`.
   *
   * A task's files are staged in the project it had when they were attached;
   * moved to another project, it still names them, and that project's chat
   * (`/list`, a session opened on it) and its `.agent/references/todo/` copy
   * look only in its own staging. A copy rather than a move: the old
   * project's chats may still show the file. A scanned PDF's page pictures,
   * staged as uploads of their own, come along. True when the file is in
   * `projectId` afterwards.
   */
  async carryOver(projectId: string, uploadId: string, from: readonly string[]): Promise<boolean> {
    if (!isId(uploadId)) return false;
    const target = this.#directory(projectId);
    if (await this.#read(target, uploadId)) return true;
    for (const source of from) {
      if (source === projectId) continue;
      const directory = this.#directory(source);
      const upload = await this.#read(directory, uploadId);
      if (!upload) continue;
      await mkdir(target, { recursive: true });
      await copyFile(resolve(directory, uploadId), resolve(target, uploadId));
      for (const suffix of [".txt", ".description.txt", ".thumb.png"]) {
        await copyFile(resolve(directory, `${uploadId}${suffix}`), resolve(target, `${uploadId}${suffix}`)).catch(() => {});
      }
      for (const page of upload.extract?.pageImages ?? []) {
        await this.carryOver(projectId, page.id, [source]).catch(() => false);
      }
      // The record last, as in `attach`: a half-copied upload has no record and is not offered.
      await writeFile(resolve(target, `${uploadId}.json`), JSON.stringify({ ...upload, retained: true }), "utf8");
      return true;
    }
    return false;
  }

  /**
   * Keeps a staged file past its time to live.
   *
   * An image the model was shown is no longer working memory: it is part of
   * what the conversation said, and replaying the thread a week later has to
   * be able to show the same picture. Sweeping it would leave a turn that
   * cannot be reconstructed -- so the reference outlives the window.
   *
   * Idempotent, and quiet about an id it cannot find: this runs on every turn
   * over the whole history, and an upload that was attached into the
   * workspace and its record removed is not an error to report.
   */
  async retain(projectId: string, uploadId: string): Promise<void> {
    const directory = this.#directory(projectId);
    const upload = await this.#read(directory, uploadId);
    if (!upload || upload.retained) return;
    await writeFile(
      resolve(directory, `${uploadId}.json`),
      JSON.stringify({ ...upload, retained: true }),
      "utf8",
    );
  }

  /**
   * A staged file's bytes, or null when there are none to read.
   *
   * Null rather than a throw, because every caller is rendering a
   * conversation: an image that has been swept, or attached into the
   * workspace and its staging record removed, is a gap to describe rather
   * than a turn to fail.
   */
  async readBytes(
    projectId: string,
    uploadId: string,
  ): Promise<{ bytes: Buffer; contentType: string } | null> {
    const directory = this.#directory(projectId);
    const upload = await this.#read(directory, uploadId);
    if (!upload) return null;
    try {
      return { bytes: await readFile(resolve(directory, uploadId)), contentType: upload.contentType };
    } catch {
      return null;
    }
  }

  /**
   * A staged file opened for sending, rather than read whole: uploads go up
   * to `UPLOAD_MAX_BYTES`, and the content route only ever pipes them on.
   */
  async openStream(
    projectId: string,
    uploadId: string,
    rangeHeader?: string,
  ): Promise<{ stream: ReadStream; size: number; contentType: string; range: ByteRange | null | "unsatisfiable" } | null> {
    const directory = this.#directory(projectId);
    const upload = await this.#read(directory, uploadId);
    if (!upload) return null;
    try {
      const handle = await open(resolve(directory, uploadId), "r");
      const { size } = await handle.stat();
      const range = parseRange(rangeHeader, size);
      if (range === "unsatisfiable") {
        await handle.close();
        return { stream: Readable.from([]) as unknown as ReadStream, size, contentType: upload.contentType, range };
      }
      return { stream: handle.createReadStream(streamRange(range)), size, contentType: upload.contentType, range };
    } catch {
      return null;
    }
  }

  /** Forgets a staged file. Used when the composer drops a chip. */
  async discard(projectId: string, uploadId: string): Promise<boolean> {
    if (!isId(uploadId)) return false;
    const directory = this.#directory(projectId);
    if (!(await this.#read(directory, uploadId))) return false;

    await rm(resolve(directory, uploadId), { force: true });
    await rm(resolve(directory, `${uploadId}.json`), { force: true });
    await rm(resolve(directory, `${uploadId}.txt`), { force: true });
    await rm(resolve(directory, `${uploadId}.description.txt`), { force: true });
    await rm(resolve(directory, `${uploadId}.thumb.png`), { force: true });
    this.onChange?.({ projectId, uploadId, change: "deleted" });
    return true;
  }

  /** Everything staged for a project, when the project itself is deleted. */
  async discardAll(projectId: string): Promise<void> {
    await rm(this.#directory(projectId), { recursive: true, force: true });
  }

  /**
   * Drops staging past its time to live.
   *
   * Attachments are working memory, not storage: a file nobody referred to
   * within the window was context for a question that has been answered, and
   * keeping it forever turns a chat box into an unmanaged disk.
   */
  async sweep(now = Date.now()): Promise<number> {
    let projects: string[];
    try {
      projects = await readdir(this.#root);
    } catch {
      return 0;
    }

    let removed = 0;
    for (const projectId of projects) {
      const directory = resolve(this.#root, projectId);
      for (const upload of await this.list(projectId)) {
        // Retained uploads are referenced by a message and are no longer
        // working memory. `discardAll` still takes them when the project goes.
        if (upload.retained) continue;
        if (now - Date.parse(upload.stagedAt) < this.limits.ttlMs) continue;
        await rm(resolve(directory, upload.id), { force: true });
        await rm(resolve(directory, `${upload.id}.json`), { force: true });
        await rm(resolve(directory, `${upload.id}.txt`), { force: true });
        await rm(resolve(directory, `${upload.id}.description.txt`), { force: true });
        await rm(resolve(directory, `${upload.id}.thumb.png`), { force: true });
        removed++;
      }
    }
    return removed;
  }

  #directory(projectId: string): string {
    if (!isId(projectId)) throw new PathError("invalid project id");
    return resolve(this.#root, projectId);
  }

  /**
   * One upload's metadata, or null if it is not usable.
   *
   * A record whose bytes are missing counts as gone rather than as an error:
   * it is what a half-finished attach or an interrupted write leaves behind,
   * and reporting it would offer the model an id that cannot be placed.
   */
  async #read(directory: string, uploadId: string): Promise<StagedUpload | null> {
    if (!isId(uploadId)) return null;
    try {
      const raw = await readFile(resolve(directory, `${uploadId}.json`), "utf8");
      const parsed = JSON.parse(raw) as StagedUpload;
      if (parsed.id !== uploadId) return null;
      const info = await stat(resolve(directory, uploadId));
      return { ...parsed, size: info.size };
    } catch {
      return null;
    }
  }
}

/**
 * The most of a text attachment the chat's preview will show.
 *
 * The same 256 KB the composer will inline into a message, and for the same
 * reason: past this a file is something to download and open, not something to
 * read in a dialog. The route says when it has cut one, so the dialog can
 * point at the download rather than pretend it showed the whole file.
 */
export const UPLOAD_TEXT_PREVIEW_BYTES = 256 * 1024;

/**
 * A `Content-Disposition` that names a download without trusting the name.
 *
 * Two forms, as RFC 6266 asks for: a plain `filename` stripped to printable
 * ASCII for a client that reads only that one, and `filename*` carrying the
 * real name percent-encoded as UTF-8. Names reaching here have been through
 * `safeName`, which takes out control characters and quotes; this removes what
 * is left that would end the header value early or leave a raw non-ASCII byte
 * in it -- neither of which is valid HTTP, whatever the file was called.
 *
 * It lives beside `safeName` because it is the same question asked at the other
 * end: that one decides what an uploaded name may become, this one decides what
 * may be said about it on the way back out.
 */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;]/g, "_") || "attachment";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * A filename reduced to something that can safely become a path segment.
 *
 * Only ever used to build a *default* destination -- the caller may name any
 * path they like, and that one is checked by the workspace resolver. This
 * keeps the common case ("add this file") from needing one.
 */
export function safeName(name: string): string {
  // Both separators, because a Windows client sends backslashes and the
  // last segment is the filename in either convention.
  const base = name.split(/[/\\]/).pop() ?? "";
  const cleaned = base
    // Control characters, and the characters that mean something to a
    // filesystem or a URL. Spaces survive: they are ordinary in a filename,
    // and nothing here builds a shell string out of it.
    .replace(/[\u0000-\u001f\u007f<>:"|?*\\]/g, "")
    // A leading dot would hide the attachment in the file tree, which is
    // not what anyone attaching a file meant.
    .replace(/^\.+/, "")
    .trim();

  if (!cleaned) return "attachment";
  if (cleaned.length <= 120) return cleaned;

  // Truncated from the middle of the stem so the extension survives -- it is
  // what decides how the file is opened.
  const ext = extname(cleaned).slice(0, 16);
  return cleaned.slice(0, 120 - ext.length) + ext;
}

/** UUIDs only: ids come from `randomUUID`, and anything else is a probe. */
function isId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** The marker the harness writes in the folder's `.gitignore`, so a project's own folder is never taken for it. */
const ATTACHMENTS_GITIGNORE_MARK = "# Attachments copied in for the agent to read.";

/**
 * `.agent/session/` with its `.gitignore` of `*`, so nothing the harness
 * puts there -- attachments, the browser's shots -- reaches a commit.
 */
async function ignoreSessionDir(root: string): Promise<void> {
  const dir = join(root, SESSION_DIR);
  await mkdir(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if (!(await lstat(ignore).catch(() => null))) await writeFile(ignore, SESSION_DIR_GITIGNORE, "utf8");
}

/**
 * Moves a workspace's older attachments folders -- the top-level
 * `.attachments/`, then `.agent/attachments/` (the harness's, by their
 * `.gitignore`) -- into `.agent/session/attachments/`, or drops them when the
 * new one is already there: every copy can be placed again from the staged
 * upload. A link, a file, or a project's own folder of that name is left alone.
 */
async function moveLegacyAttachments(root: string, folder: string): Promise<void> {
  for (const old of LEGACY_ATTACHMENTS_DIRS) {
    const legacy = join(root, old);
    const info = await lstat(legacy).catch(() => null);
    if (!info?.isDirectory()) continue;
    const mark = await readFile(join(legacy, ".gitignore"), "utf8").catch(() => "");
    if (!mark.startsWith(ATTACHMENTS_GITIGNORE_MARK)) continue;
    try {
      if (await lstat(folder).catch(() => null)) {
        await rm(legacy, { recursive: true, force: true });
      } else {
        await mkdir(dirname(folder), { recursive: true });
        await rename(legacy, folder);
      }
    } catch {
      // Left where it was; the new folder is made beside it.
    }
  }
}

/** How long a copy in `.agent/session/attachments/` is kept after it was last placed. */
const ATTACHMENT_COPY_TTL_MS = 7 * 24 * 3600_000;

/** Drops `.agent/session/attachments/<id>/` folders nobody has placed for a week. */
async function pruneOld(folder: string, now = Date.now()): Promise<void> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[0-9a-f]{8}$/.test(entry.name)) continue;
    const info = await stat(join(folder, entry.name)).catch(() => null);
    if (info && now - info.mtimeMs > ATTACHMENT_COPY_TTL_MS) {
      await rm(join(folder, entry.name), { recursive: true, force: true });
    }
  }
}

/**
 * Puts a staged file in a tree without a second copy of its bytes: a hard
 * link to the staged one, made read-only so a tool cannot rewrite the
 * original through it (one that deletes and recreates the file only breaks
 * the link). Across filesystems, a clone where the filesystem has them, else
 * a copy.
 */
async function placeShared(source: string, destination: string): Promise<void> {
  await rm(destination, { force: true });
  try {
    await link(source, destination);
    await chmod(destination, 0o444);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV" && code !== "EPERM" && code !== "EMLINK") throw error;
    await copyFile(source, destination, constants.COPYFILE_FICLONE);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

// Re-exported so a route can catch every staging failure from one import.
export { PathError, UnknownUploadError, UploadConflictError };
export type { StagedUpload };
