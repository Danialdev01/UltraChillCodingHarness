import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { EmbeddedExecutor } from "./embedded-executor.js";

it("requires a secret, loopback and embedded storage for native sign-in", () => {
  const env = {
    NODE_ENV: "production", UCCH_NATIVE: "1", DATABASE_DRIVER: "pglite", DATABASE_URL: "memory://",
    HOST: "127.0.0.1", UCCH_LOCAL_SECRET: "a".repeat(43),
  } as NodeJS.ProcessEnv;
  expect(loadConfig(env).DEV_AUTH_BYPASS).toBe(false);
  for (const override of [{ HOST: "0.0.0.0" }, { UCCH_LOCAL_SECRET: "" }, { DATABASE_DRIVER: "postgres" }]) {
    expect(() => loadConfig({ ...env, ...override })).toThrow(/UCCH Native requires/);
  }
});

it("runs locally with a confined workspace and explicit environment", async () => {
  const root = await mkdtemp(join(tmpdir(), "embedded-"));
  try {
    const executor = new EmbeddedExecutor(root, { extraEnv: () => ({ MARK: "local" }) });
    const result = await executor.exec([process.execPath, "-e", "console.log(process.env.MARK)"], { timeoutMs: 5000 });
    expect(result.stdout.trim()).toBe("local");
    await executor.writeFile("note", "test");
    expect(await executor.readFile("note")).toBe("test");
    expect(() => executor.resolve("../outside")).toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
