import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { nativeAccount } from "./native-account.js";

it("applies only account metadata and forgets it on sign-out, including after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-account-"));
  try {
    const port = Object.assign(new EventEmitter(), { postMessage: vi.fn() });
    const set = vi.fn(() => ({ where: async () => {} }));
    const db = { update: () => ({ set }) } as never;
    const account = await nativeAccount(db, root, port);
    expect(port.postMessage).toHaveBeenCalledWith({ type: "account-ready" });
    const defaults = { owner: "owner", harness: "codex", model: "test", git: { name: "Ada", email: null },
      github: { linked: false, login: null }, appearance: { sidebarMode: "sessions" }, workspaceId: "w" };
    port.emit("message", { data: { type: "device-account", defaults: { ...defaults, token: "secret" } } });
    expect(await account()).toEqual({ defaults });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ defaultProvider: "codex", name: "Ada" }));
    expect(await (await nativeAccount(db, root))()).toEqual({ defaults });
    port.emit("message", { data: { type: "device-revoked" } });
    expect(await account()).toEqual({ defaults: null });
    // Unlinked, it is still the same person's computer.
    expect(set).toHaveBeenLastCalledWith({ defaultProvider: null, defaultModel: null, sidebarMode: null });
    const profile = { name: null, login: "ada", email: "ada@example.org", avatarUrl: null, sessionBranches: true };
    port.emit("message", { data: { type: "cloud-profile", profile: { ...profile, userId: "u", isServerAdmin: true } } });
    await account();
    expect(set).toHaveBeenLastCalledWith({ name: "ada", email: "ada@example.org", avatarUrl: null, sessionBranches: true });
    expect(await (await nativeAccount(db, root))()).toEqual({ defaults: null });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
