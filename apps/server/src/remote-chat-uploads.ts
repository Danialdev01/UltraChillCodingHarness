import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { UploadStaging } from "@ucch/agent";
import type { RemoteChatAttachment } from "@ucch/protocol";
import { safeName } from "./uploads.js";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A staged file's record, beside its bytes as `{id}.json`. */
interface StagedRecord extends RemoteChatAttachment {
  chatId: string;
  stagedAt: string;
}

/** Raised for an upload that is refused: empty, too large, or misnamed. */
export class RemoteUploadError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413,
  ) {
    super(message);
  }
}

/**
 * Files picked in the remote agent's composer, staged on this server until
 * the message that carries them is sent: `<root>/<userId>/<uploadId>`, the
 * record beside it as JSON. Per person, because the conversations are:
 * an id is only ever looked up under its uploader's folder. Swept a day
 * after they were staged or last read by a turn (`retain`), so an image a
 * conversation keeps showing stays while it is in use.
 */
export class RemoteChatUploads {
  constructor(
    private readonly root: string,
    private readonly limits: { maxBytes: number; ttlMs: number },
  ) {}

  startSweeper(everyMs = 30 * 60_000, onError: (error: unknown) => void = () => {}): NodeJS.Timeout {
    const timer = setInterval(() => void this.sweep().catch(onError), everyMs);
    timer.unref();
    return timer;
  }

  async stage(userId: string, chatId: string, name: string, mediaType: string, bytes: Buffer): Promise<RemoteChatAttachment> {
    if (bytes.length === 0) throw new RemoteUploadError("the file is empty", 400);
    if (bytes.length > this.limits.maxBytes) {
      throw new RemoteUploadError(`the file is larger than the ${Math.round(this.limits.maxBytes / (1024 * 1024))} MB limit`, 413);
    }
    const directory = this.#directory(userId);
    await mkdir(directory, { recursive: true });
    const record: StagedRecord = {
      uploadId: randomUUID(),
      name: safeName(name),
      mediaType: mediaType.slice(0, 255) || "application/octet-stream",
      size: bytes.length,
      chatId,
      stagedAt: new Date().toISOString(),
    };
    await writeFile(resolve(directory, record.uploadId), bytes);
    await writeFile(resolve(directory, `${record.uploadId}.json`), JSON.stringify(record), "utf8");
    return { uploadId: record.uploadId, name: record.name, mediaType: record.mediaType, size: record.size };
  }

  /** A staged file and its bytes; null when it is gone or not this person's. */
  async get(userId: string, uploadId: string): Promise<{ file: RemoteChatAttachment; bytes: Buffer } | null> {
    if (!ID.test(uploadId) || !ID.test(userId)) return null;
    const directory = this.#directory(userId);
    try {
      const record = JSON.parse(await readFile(resolve(directory, `${uploadId}.json`), "utf8")) as StagedRecord;
      if (record.uploadId !== uploadId) return null;
      const bytes = await readFile(resolve(directory, uploadId));
      return { file: { uploadId, name: record.name, mediaType: record.mediaType, size: bytes.length }, bytes };
    } catch {
      return null;
    }
  }

  /** Keeps a file another day, because a turn just read it. Silent about one that is gone. */
  async retain(userId: string, uploadId: string): Promise<void> {
    if (!ID.test(uploadId) || !ID.test(userId)) return;
    const now = new Date();
    await utimes(resolve(this.#directory(userId), `${uploadId}.json`), now, now).catch(() => {});
  }

  async discard(userId: string, uploadId: string): Promise<boolean> {
    if (!ID.test(uploadId) || !ID.test(userId)) return false;
    const directory = this.#directory(userId);
    const there = await stat(resolve(directory, `${uploadId}.json`)).then(() => true, () => false);
    await rm(resolve(directory, uploadId), { force: true });
    await rm(resolve(directory, `${uploadId}.json`), { force: true });
    return there;
  }

  /** Drops files staged or last retained more than the time to live ago. */
  async sweep(now = Date.now()): Promise<number> {
    let people: string[];
    try {
      people = await readdir(this.root);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const userId of people) {
      if (!ID.test(userId)) continue;
      const directory = resolve(this.root, userId);
      for (const name of await readdir(directory).catch(() => [] as string[])) {
        if (!name.endsWith(".json")) continue;
        const info = await stat(resolve(directory, name)).catch(() => null);
        if (!info || now - info.mtimeMs < this.limits.ttlMs) continue;
        const id = name.slice(0, -".json".length);
        await rm(resolve(directory, id), { force: true });
        await rm(resolve(directory, name), { force: true });
        removed++;
      }
    }
    return removed;
  }

  /**
   * One person's staging as the native loop reads it, for the pictures in
   * a conversation's history. Only `retain` and `readBytes` mean anything:
   * nothing is placed into a project from here.
   */
  stagingFor(userId: string): UploadStaging {
    return {
      list: async () => [],
      attach: async () => {
        throw new Error("files cannot be attached here");
      },
      retain: (_projectId, uploadId) => this.retain(userId, uploadId),
      readBytes: async (_projectId, uploadId) => {
        const found = await this.get(userId, uploadId);
        return found ? { bytes: found.bytes, contentType: found.file.mediaType } : null;
      },
    };
  }

  #directory(userId: string): string {
    if (!ID.test(userId)) throw new RemoteUploadError("invalid user", 400);
    return resolve(this.root, userId);
  }
}
