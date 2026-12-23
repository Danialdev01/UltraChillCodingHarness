import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SshHostRow } from "@ucch/db";
import type { WorkspacePermission } from "@ucch/protocol";
import { registerSshRoutes, REMOTE_UNWATCHED_MS } from "./ssh-routes.js";
import { summarizeSshHost, type SshHostService, type SshPool } from "./ssh-hosts.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REMOTE_CHAT_MAX_UPLOAD_BYTES } from "@ucch/protocol";
import { RemoteChatReactor } from "./remote-chat.js";
import { MemoryRemoteChatStore } from "./remote-chat-store.js";
import { RemoteChatUploads } from "./remote-chat-uploads.js";
import { encryptSecret } from "./crypto.js";

const SECRET = "ab".repeat(32);
const WS = "11111111-1111-4111-8111-111111111111";
const HOST = "22222222-2222-4222-8222-222222222222";

const ROLES: Record<string, WorkspacePermission[]> = {
  viewer: ["workspace.view"],
  writer: ["workspace.view", "project.write"],
  manager: ["workspace.view", "project.write", "workspace.manage"],
  outsider: [],
};

let role: keyof typeof ROLES | null;
let app: ReturnType<typeof Fastify>;
let row: SshHostRow;
const openRemote = vi.fn(() => true);

beforeEach(async () => {
  role = "manager";
  openRemote.mockClear();
  row = {
    id: HOST,
    workspaceId: WS,
    name: "web",
    host: "203.0.113.10",
    port: 22,
    username: "deploy",
    authMethod: "password",
    secretEncrypted: encryptSecret("hunter2", SECRET),
    passphraseEncrypted: null,
    hostKeySha256: "SHA256:abc",
    createdBy: null,
    createdAt: new Date(0),
  } as SshHostRow;
  const hosts = {
    list: async () => [summarizeSshHost(row)],
    get: async (id: string) => (id === HOST ? row : null),
    create: async (_ws: string, input: { name: string }) => summarizeSshHost({ ...row, name: input.name }),
    update: async () => summarizeSshHost(row),
    setHostKey: async () => {},
    remove: async () => {},
  } as unknown as SshHostService;
  app = Fastify();
  registerSshRoutes(app, {
    principalFor: async () => (role ? { userId: role } : null),
    workspaceAllows: async (ws, userId, permission) => ws === WS && (ROLES[userId] ?? []).includes(permission),
    hosts,
    pool: { drop: () => {}, get: async () => { throw new Error("no network in tests"); } } as unknown as SshPool,
    terminals: { openRemote, mayWatch: () => true, has: () => false, close: () => {}, tap: () => null },
    chats: { dropHost: () => {} } as unknown as RemoteChatReactor,
    chatUploads: {} as RemoteChatUploads,
    secretKey: SECRET,
    maxUploadBytes: 1024,
    probe: async () => "SHA256:abc",
    shell: (() => ({})) as never,
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
});

const create = { name: "db", host: "203.0.113.11", username: "root", authMethod: "password", secret: "pw" };

describe("ssh routes", () => {
  it("never sends a stored secret back", async () => {
    const response = await app.inject(`/api/workspaces/${WS}/ssh-hosts`);
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("hunter2");
    expect(response.body).not.toContain("secretEncrypted");
    expect(response.json().hosts?.[0] ?? response.json()[0]).toMatchObject({ name: "web", hostKeySha256: "SHA256:abc" });
  });

  it("lets viewers list, writers connect, and only managers add or remove", async () => {
    const terminal = { method: "POST" as const, url: `/api/ssh-hosts/${HOST}/terminals`, payload: { terminalId: crypto.randomUUID(), cols: 80, rows: 24 } };
    const add = { method: "POST" as const, url: `/api/workspaces/${WS}/ssh-hosts`, payload: create };
    const remove = { method: "DELETE" as const, url: `/api/ssh-hosts/${HOST}` };

    role = "viewer";
    expect((await app.inject(`/api/workspaces/${WS}/ssh-hosts`)).statusCode).toBe(200);
    expect((await app.inject(terminal)).statusCode).toBe(403);
    expect((await app.inject(add)).statusCode).toBe(403);

    role = "writer";
    expect((await app.inject(terminal)).statusCode).toBeLessThan(300);
    expect(openRemote).toHaveBeenCalledOnce();
    expect((await app.inject(add)).statusCode).toBe(403);
    expect((await app.inject(remove)).statusCode).toBe(403);

    role = "manager";
    expect((await app.inject(add)).statusCode).toBeLessThan(300);
    expect((await app.inject(remove)).statusCode).toBeLessThan(300);
  });

  it("hides a host from someone outside its workspace, and asks the signed-out to sign in", async () => {
    role = "outsider";
    expect((await app.inject(`/api/ssh-hosts/${HOST}`)).statusCode).toBe(404);
    expect((await app.inject(`/api/workspaces/${WS}/ssh-hosts`)).statusCode).toBe(404);
    role = null;
    expect((await app.inject(`/api/ssh-hosts/${HOST}`)).statusCode).toBe(401);
  });
});

describe("remote shells nobody watches", () => {
  it("are closed after the grace, and kept while a socket watches", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      let watching = true;
      const close = vi.fn();
      const local = Fastify();
      registerSshRoutes(local, {
        principalFor: async () => ({ userId: "writer" }),
        workspaceAllows: async (_ws, userId, permission) => (ROLES[userId] ?? []).includes(permission),
        hosts: { get: async () => row, setHostKey: async () => {} } as unknown as SshHostService,
        pool: {} as SshPool,
        terminals: { openRemote: () => true, mayWatch: () => true, has: () => close.mock.calls.length === 0, close, tap: () => null },
        watched: () => watching,
        chats: {} as RemoteChatReactor,
        chatUploads: {} as RemoteChatUploads,
        secretKey: SECRET,
        maxUploadBytes: 1024,
        shell: (() => ({})) as never,
      });
      const opened = await local.inject({
        method: "POST",
        url: `/api/ssh-hosts/${HOST}/terminals`,
        payload: { terminalId: crypto.randomUUID(), cols: 80, rows: 24 },
      });
      expect(opened.statusCode).toBe(201);
      await vi.advanceTimersByTimeAsync(REMOTE_UNWATCHED_MS * 3);
      expect(close).not.toHaveBeenCalled();
      watching = false;
      await vi.advanceTimersByTimeAsync(REMOTE_UNWATCHED_MS - 15_000);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(close).toHaveBeenCalledOnce();
      await local.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the server agent's routes", () => {
  const USER_ID = "55555555-5555-4555-8555-555555555555";
  let local: ReturnType<typeof Fastify>;
  let who: string;
  let dir: string;
  let release: () => void;

  beforeEach(async () => {
    who = "writer";
    dir = await mkdtemp(join(tmpdir(), "ssh-chat-"));
    const uploads = new RemoteChatUploads(dir, { maxBytes: REMOTE_CHAT_MAX_UPLOAD_BYTES, ttlMs: 60_000 });
    const chats = new RemoteChatReactor(
      {
        native: (input) =>
          new Promise((resolve, reject) => {
            release = () => resolve({ text: "", model: "m", usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }, costUsd: 0 });
            input.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
          }),
      },
      { store: new MemoryRemoteChatStore(), uploads, publishToUser: () => {} },
    );
    local = Fastify();
    local.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: 1024 }, (_request: unknown, body: Buffer, done: (error: Error | null, body: Buffer) => void) => done(null, body));
    registerSshRoutes(local, {
      // Each role signs in as its own person, so ownership can be told apart.
      principalFor: async () => ({ userId: who === "writer" ? USER_ID : "66666666-6666-4666-8666-666666666666" }),
      workspaceAllows: async (ws, _userId, permission) => ws === WS && ROLES.writer!.includes(permission),
      hosts: { get: async (id: string) => (id === HOST ? row : null) } as unknown as SshHostService,
      pool: { get: async () => ({ home: "/root", exec: async () => ({ stdout: "" }) }) } as unknown as SshPool,
      terminals: { openRemote: () => true, mayWatch: () => true, has: () => false, close: () => {}, tap: () => null },
      chats,
      chatUploads: uploads,
      secretKey: SECRET,
      maxUploadBytes: 1024,
      shell: (() => ({})) as never,
    });
    await local.ready();
  });
  afterEach(async () => {
    release?.();
    await local.close();
    await rm(dir, { recursive: true, force: true });
  });

  const message = (chatId: string, text: string, extra: Record<string, unknown> = {}) =>
    local.inject({ method: "POST", url: `/api/ssh-hosts/${HOST}/chat`, payload: { chatId, text, ...extra } });

  it("lists, reads and deletes a conversation for its author only", async () => {
    const chatId = crypto.randomUUID();
    expect((await message(chatId, "check disk", { provider: "native", effort: "low" })).statusCode).toBe(202);
    const listed = await local.inject(`/api/ssh-hosts/${HOST}/chats`);
    expect(listed.json().chats).toMatchObject([{ id: chatId, title: "check disk", effort: "low", running: true }]);
    const history = await local.inject(`/api/remote-chats/${chatId}`);
    expect(history.json()).toMatchObject({ hostId: HOST, title: "check disk", running: true, queued: [] });

    who = "other";
    expect((await local.inject(`/api/ssh-hosts/${HOST}/chats`)).json().chats).toEqual([]);
    expect((await local.inject(`/api/remote-chats/${chatId}`)).statusCode).toBe(404);
    expect((await local.inject({ method: "DELETE", url: `/api/remote-chats/${chatId}` })).statusCode).toBe(404);
    expect((await message(chatId, "hijack")).statusCode).toBe(404);

    who = "writer";
    expect((await local.inject({ method: "DELETE", url: `/api/remote-chats/${chatId}` })).statusCode).toBe(204);
    expect((await local.inject(`/api/remote-chats/${chatId}`)).statusCode).toBe(404);
  });

  it("queues a message sent while the agent works, and takes it off again", async () => {
    const chatId = crypto.randomUUID();
    await message(chatId, "first");
    const queued = (await message(chatId, "second")).json().queued;
    expect(queued).toMatchObject({ text: "second" });
    expect((await local.inject(`/api/remote-chats/${chatId}`)).json().queued).toHaveLength(1);
    const remove = { method: "DELETE" as const, url: `/api/remote-chats/${chatId}/queue/${queued.id}` };
    expect((await local.inject(remove)).statusCode).toBe(204);
    expect((await local.inject(remove)).statusCode).toBe(404);
  });

  it("refuses a message with more than six attachments, or an unknown provider", async () => {
    const file = { uploadId: crypto.randomUUID(), name: "a", mediaType: "text/plain", size: 1 };
    expect((await message(crypto.randomUUID(), "x", { attachments: Array(7).fill(file) })).statusCode).toBe(400);
    expect((await message(crypto.randomUUID(), "x", { provider: "gpt" })).statusCode).toBe(400);
  });

  it("stages files up to 10 MB for their uploader, past the server's ordinary limit", async () => {
    const chatId = crypto.randomUUID();
    const url = `/api/remote-chats/${chatId}/uploads?name=notes.txt&type=text/plain`;
    const headers = { "content-type": "application/octet-stream" };
    const staged = await local.inject({ method: "POST", url, headers, payload: Buffer.alloc(4096, 1) });
    expect(staged.statusCode, staged.body).toBe(201);
    expect(staged.json()).toMatchObject({ name: "notes.txt", mediaType: "text/plain", size: 4096 });
    const big = await local.inject({ method: "POST", url, headers, payload: Buffer.alloc(REMOTE_CHAT_MAX_UPLOAD_BYTES + 1) });
    expect(big.statusCode).toBe(413);
    expect((await local.inject({ method: "POST", url: `/api/remote-chats/${chatId}/uploads?type=x`, headers, payload: Buffer.from("x") })).statusCode).toBe(400);

    const discard = { method: "DELETE" as const, url: `/api/remote-chats/${chatId}/uploads/${staged.json().uploadId}` };
    who = "other";
    expect((await local.inject(discard)).statusCode).toBe(404);
    who = "writer";
    expect((await local.inject(discard)).statusCode).toBe(204);
  });
});
