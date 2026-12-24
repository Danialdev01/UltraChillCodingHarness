export type RouterSession = { session: Pick<Electron.Session, "fetch">; origin: string; owner: string };

/** Only the bundled server can request a model stream. No renderer IPC or caller-supplied URL. */
export function routerRelay(current: () => RouterSession | null, send: (message: unknown) => void) {
  const active = new Map<string, AbortController>();
  async function run(id: string, body?: string, keyId?: string) {
    const controller = new AbortController();
    active.set(id, controller);
    try {
      const account = current();
      if (!account?.owner) throw new Error();
      const { session, origin, owner } = account;
      const response = await session.fetch(origin + (body ? "/api/native-router/chat" : "/api/models"), {
        method: body ? "POST" : "GET", credentials: "include", redirect: "error",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(body ? 900_000 : 15_000)]),
        headers: { origin, "content-type": "application/json", "x-router-owner": owner, "x-router-key": keyId ?? "" },
        body,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        send({ type: "router-response", id, error: response.status === 422 ? "Select a configured cloud model key." : "Cloud router unavailable. Check your connection and cloud login." });
        return;
      }
      const reader = response.body.getReader();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        send({ type: "router-response", id, chunk: chunk.value });
      }
      send({ type: "router-response", id, done: true });
    } catch {
      if (!controller.signal.aborted) send({ type: "router-response", id, error: "Cloud router unavailable. Check your connection and cloud login." });
    } finally {
      active.delete(id);
    }
  }
  return {
    request({ id, body, keyId }: { id: string; body?: string; keyId?: string }) { void run(id, body, keyId); },
    cancel(id: string) { active.get(id)?.abort(); },
    close() { for (const controller of active.values()) controller.abort(); },
  };
}
