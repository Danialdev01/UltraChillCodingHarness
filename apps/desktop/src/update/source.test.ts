import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InstallScript, releaseVersion } from "./source-install.js";
import { InstallError, outsideEnv, SourceUpdater, type SourceUpdaterOptions } from "./source.js";
import type { UpdateStatus } from "./status.js";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);

function setup(over: Partial<SourceUpdaterOptions> = {}) {
  const statuses: UpdateStatus[] = [];
  const install = vi.fn(async () => {});
  const restart = vi.fn();
  const updater = new SourceUpdater({
    release: async () => null,
    newest: async () => NEW,
    current: async () => ({ sha: OLD, version: "0.1.1" }),
    install,
    restart,
    working: () => false,
    onStatus: (status) => statuses.push(status),
    ...over,
  });
  return { updater, statuses, install, restart };
}

afterEach(() => vi.useRealTimers());

describe("SourceUpdater", () => {
  it("builds the newest commit and restarts, without another click", async () => {
    const { updater, statuses, install, restart } = setup();
    await updater.checkNow();
    expect(statuses).toEqual([{ state: "checking" }, { state: "installing", building: true }, { state: "restart", version: "bbbbbbb" }]);
    expect([install.mock.calls.length, restart.mock.calls.length]).toEqual([1, 1]);
  });

  it("builds nothing when this copy is the newest", async () => {
    const { updater, statuses, install } = setup({ newest: async () => OLD });
    await updater.checkNow();
    expect(statuses.at(-1)).toEqual({ state: "current", version: "0.1.1" });
    expect(install).not.toHaveBeenCalled();
  });

  it("changes to a published release, whatever this copy was built from", async () => {
    const { updater, statuses, restart } = setup({ release: async () => "1.9.0", newest: async () => OLD });
    await updater.checkNow();
    expect(statuses.slice(1)).toEqual([{ state: "installing" }, { state: "restart", version: "1.9.0" }]);
    expect(restart).toHaveBeenCalledOnce();
  });

  it("restarts only when the work here is done", async () => {
    vi.useFakeTimers();
    let working = true;
    const { updater, statuses, install, restart } = setup({ working: () => working });
    await updater.checkNow();
    expect(statuses.at(-1)).toEqual({ state: "waiting" });
    await updater.checkNow();
    expect(install).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(10_000);
    expect(restart).not.toHaveBeenCalled();
    working = false;
    vi.advanceTimersByTime(10_000);
    expect(restart).toHaveBeenCalledOnce();
  });

  it("runs one build at a time", async () => {
    let done = () => {};
    const install = vi.fn(() => new Promise<void>((resolve) => { done = resolve; }));
    const { updater } = setup({ install });
    const first = updater.checkNow();
    await vi.waitFor(() => expect(install).toHaveBeenCalled());
    await updater.checkNow();
    done();
    await first;
    expect(install).toHaveBeenCalledOnce();
  });

  it("says why it failed, and can be tried again", async () => {
    const install = vi.fn(async () => {}).mockRejectedValueOnce(new InstallError("sudo: a terminal is required to read the password"));
    const { updater, statuses, restart } = setup({ install });
    await updater.checkNow();
    expect(statuses.at(-1)).toMatchObject({ state: "error", message: expect.stringContaining("system packages") });
    expect(restart).not.toHaveBeenCalled();
    await updater.checkNow();
    expect(restart).toHaveBeenCalledOnce();
  });
});

describe("outsideEnv", () => {
  it("takes the AppImage's folders out and keeps the rest", () => {
    const env = outsideEnv({ APPDIR: "/tmp/.mount_U", APPIMAGE: "/x", PATH: "/tmp/.mount_U:/tmp/.mount_U/usr/sbin:/usr/bin", LD_LIBRARY_PATH: "/tmp/.mount_U/usr/lib", HOME: "/home/me" });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/me" });
  });
});

describe("the install script", () => {
  it("runs with `install`, keeps its output, and reports a failure with it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ucch-source-"));
    try {
      const script = join(dir, "arch.sh");
      await writeFile(script, 'echo "$1 $UCCH_RELEASE_REPO"; [ ! -e "$0.fail" ] || { echo broken >&2; exit 1; }\n');
      await chmod(script, 0o755);
      const logFile = join(dir, "update.log");
      const run = () => new InstallScript({ script, repo: "me/app", logFile }).run();
      await run();
      await vi.waitFor(async () => expect(await readFile(logFile, "utf8")).toBe("install me/app\n"));
      await writeFile(`${script}.fail`, "");
      await expect(run()).rejects.toMatchObject({ output: expect.stringContaining("broken") });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads the release's version, and none from a 404", async () => {
    const answer = (status: number, body = "") => (async () => new Response(body, { status })) as typeof fetch;
    expect(await releaseVersion("me/app", answer(200, "version: 1.9.0\npath: x\n"))).toBe("1.9.0");
    expect(await releaseVersion("me/app", answer(404))).toBeNull();
    await expect(releaseVersion("me/app", answer(500))).rejects.toThrow("HTTP 500");
  });
});
