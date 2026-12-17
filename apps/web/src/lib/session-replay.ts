import type { UcchClient } from "./client";
import { ThreadStore } from "./thread-store";

type NoteChange = (path: string, change: "added" | "modified" | "deleted") => void;

function subscribe(client: UcchClient, id: string) {
  const store = new ThreadStore(id);
  let noteChanged: NoteChange | undefined;
  const held = client.hold(
    { name: "thread", threadId: id },
    (row) => {
      store.push(row);
      if (row.event.type === "file.changed") noteChanged?.(row.event.path, row.event.change);
    },
    (older, done) => store.backfill(older, done),
  );
  const offEvent = client.onEvent((row) => {
    if (row.seq !== null) store.push(row);
  });
  const offReconnect = client.onReconnect(() => store.reset());
  // A drop loses what streamed, so the history is asked for again as before;
  // a hidden session goes on listening and comes back with it.
  let settled = false;
  void held.ready.then(() => (settled = true), () => {});
  return {
    client,
    store,
    ready: held.ready,
    /** Whether the newest turns have arrived; older ones may still be on their way (`store.backfilling`). */
    get settled() {
      return settled;
    },
    attach(callback: NoteChange | undefined) {
      noteChanged = callback;
    },
    off() {
      held.release();
      offEvent();
      offReconnect();
      store.dispose();
    },
  };
}

// One unclaimed click per connection. Never subscribe on hover or reuse a
// previous visit's history. If routing fails, release the server subscription.
const pending = new WeakMap<UcchClient, { id: string; take: () => ReturnType<typeof subscribe> }>();

export type SessionReplay = ReturnType<typeof subscribe>;

export function startSessionReplay(client: UcchClient, id: string) {
  const previous = pending.get(client);
  if (previous?.id === id) return;
  previous?.take().off();
  if (client.state !== "ready") return;

  const replay = subscribe(client, id);
  const discard = () => {
    if (pending.get(client)?.take === take) take().off();
  };
  const timer = setTimeout(discard, 5000);
  const offReconnect = client.onReconnect(discard);
  function take() {
    clearTimeout(timer);
    offReconnect();
    pending.delete(client);
    return replay;
  }
  pending.set(client, { id, take });
  void replay.ready.catch(discard);
}

export function openSessionReplay(client: UcchClient, id: string, noteChanged: NoteChange) {
  const click = pending.get(client);
  const replay = click?.id === id ? click.take() : subscribe(client, id);
  replay.attach(noteChanged);
  return replay;
}
