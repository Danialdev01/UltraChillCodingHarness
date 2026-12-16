import type { RunContext } from "./types.js";

/** A JSON-RPC message from Codex's app server. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the callers check each field they read
type CodexMessage = any;

/** Starts Codex's own app server and sends `initialize` as request 1. The caller must `close` it. */
export function openCodexServer(ctx: RunContext, bin: string, args: string[] = []) {
  const child = ctx.host.spawn({
    argv: [bin, "app-server", ...args], cwd: ctx.cwd, env: ctx.env, holdStdin: true,
    stdin: JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "ucch", version: "1.0.0" } } }) + "\n",
  });
  return {
    send: (message: object) => child.write(JSON.stringify(message) + "\n"),
    async *messages(): AsyncGenerator<CodexMessage> {
      for await (const { stream, line } of child.lines) {
        if (stream !== "stdout") continue;
        let message: CodexMessage;
        try { message = JSON.parse(line); } catch { continue; }
        yield message;
      }
    },
    async close(): Promise<void> {
      child.endStdin();
      child.signal("SIGKILL");
      await child.exited;
    },
  };
}

/** One answer. `refused` when the server would not initialize, so the question was never asked. */
export interface CodexAnswer {
  result?: unknown;
  error?: { message?: unknown };
  refused?: boolean;
}

/** Asks the app server one question. Starts no model turn. Throws when no answer comes; `what` names the request. */
export async function queryCodexServer(
  ctx: RunContext,
  bin: string,
  question: { args?: string[]; method: string; params: object; timeoutMs: number; what: string },
): Promise<CodexAnswer> {
  const server = openCodexServer(ctx, bin, question.args);
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Codex ${question.what} timed out`)), question.timeoutMs);
  });
  const answer = async (): Promise<CodexAnswer> => {
    for await (const message of server.messages()) {
      if (message.id === 2) return { result: message.result, error: message.error };
      if (message.id !== 1) continue;
      if (message.error) return { error: message.error, refused: true };
      server.send({ method: "initialized", params: {} });
      server.send({ id: 2, method: question.method, params: question.params });
    }
    throw new Error(`Codex exited before answering its ${question.what}`);
  };
  try {
    return await Promise.race([timeout, answer()]);
  } finally {
    clearTimeout(timer!);
    await server.close();
  }
}
