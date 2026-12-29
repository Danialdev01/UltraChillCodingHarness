import { isDelegateMethod, NodeErrorCode, type DelegateMethod } from "@ucch/protocol";
import { NodeCallError, toWireError } from "./channel.js";

/**
 * Delegated work on a desktop (plan17 Phase 5): its own server runs or asks
 * for the work, and its link process holds the way to main. Between them is
 * the shell, which passes on a fixed set of messages and nothing else.
 *
 * - `delegate-call` / `-abort` / `-result`: the desktop's server asks main.
 * - `delegate-serve` / `-serve-abort` / `-served`: main asks the desktop.
 * - `delegate-hello`: a server has started, and wants to know how the link is.
 * - `delegate-link`: how the link is.
 */
export const DELEGATE_TO_LINK = ["delegate-hello", "delegate-call", "delegate-abort", "delegate-served"] as const;
export const DELEGATE_TO_SERVER = ["delegate-link", "delegate-result", "delegate-serve", "delegate-serve-abort"] as const;

export interface DelegateLinkState {
  /** Main can be called now. */
  online: boolean;
  /** Main knows how to take and give work. */
  supported: boolean;
}

type Send = (message: Record<string, unknown>) => void;
interface Answer {
  id: string;
  ok: boolean;
  value?: unknown;
  code?: unknown;
  message?: unknown;
}

function errorOf(answer: Answer): NodeCallError {
  const code = NodeErrorCode.safeParse(answer.code);
  return new NodeCallError(code.success ? code.data : "EINTERNAL", typeof answer.message === "string" ? answer.message.slice(0, 4_000) : "the call failed");
}

/** Calls across a message port: each has an answer, a deadline, and an end when the other side goes. */
export class PortCalls {
  readonly #pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  #next = 0;
  readonly #prefix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-`;

  constructor(
    private readonly send: Send,
    private readonly types: { call: string; abort: string },
  ) {}

  call(method: DelegateMethod, params: unknown, options: { deadlineMs: number; signal?: AbortSignal | undefined }): Promise<unknown> {
    const { deadlineMs, signal } = options;
    const id = `${this.#prefix}${this.#next++}`;
    return new Promise((resolve, reject) => {
      const over = (error: NodeCallError) => {
        if (!this.#pending.has(id)) return;
        this.send({ type: this.types.abort, id });
        this.#pending.get(id)!.reject(error);
      };
      const onAbort = () => over(new NodeCallError("ECANCELLED", `${method} cancelled`));
      const timer = setTimeout(() => over(new NodeCallError("ETIMEOUT", `${method} timed out after ${deadlineMs} ms`)), deadlineMs);
      const end = () => {
        this.#pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      this.#pending.set(id, {
        resolve: (value) => { end(); resolve(value); },
        reject: (error) => { end(); reject(error); },
      });
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.send({ type: this.types.call, id, method, params, deadlineMs });
    });
  }

  answered(answer: Answer): void {
    const call = this.#pending.get(answer.id);
    if (!call) return;
    if (answer.ok) call.resolve(answer.value);
    else call.reject(errorOf(answer));
  }

  /** The other side went: nothing it was asked will be answered. */
  fail(message: string): void {
    for (const call of [...this.#pending.values()]) call.reject(new NodeCallError("ENODE_DOWN", message));
  }
}

/** Runs what arrives over a port, and answers it. */
export class PortServer {
  readonly #running = new Map<string, AbortController>();

  constructor(
    private readonly send: Send,
    private readonly answerType: string,
    private readonly run: (method: DelegateMethod, params: unknown, options: { deadlineMs: number; signal: AbortSignal }) => Promise<unknown>,
  ) {}

  async take(message: { id?: unknown; method?: unknown; params?: unknown; deadlineMs?: unknown }): Promise<void> {
    const { id, method } = message;
    if (typeof id !== "string" || this.#running.has(id)) return;
    if (typeof method !== "string" || !isDelegateMethod(method)) return this.send({ type: this.answerType, id, ok: false, code: "EUNSUPPORTED", message: "unknown call" });
    const controller = new AbortController();
    this.#running.set(id, controller);
    try {
      const deadlineMs = typeof message.deadlineMs === "number" && message.deadlineMs > 0 ? message.deadlineMs : 60_000;
      const value = await this.run(method, message.params, { deadlineMs, signal: controller.signal });
      if (!controller.signal.aborted) this.send({ type: this.answerType, id, ok: true, value });
    } catch (error) {
      if (!controller.signal.aborted) this.send({ type: this.answerType, id, ok: false, ...toWireError(error, "EINTERNAL") });
    } finally {
      this.#running.delete(id);
    }
  }

  abort(id: unknown): void {
    if (typeof id === "string") this.#running.get(id)?.abort();
  }

  abortAll(): void {
    for (const controller of this.#running.values()) controller.abort();
  }
}
