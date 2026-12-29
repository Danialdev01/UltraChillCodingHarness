import type { ServerResponse } from "node:http";
import type { DomainEventType } from "@ucch/protocol";
import type { EventBus, Publication, Topic } from "../bus.js";
import type { PublicSessions } from "./sessions.js";

/**
 * Live events for another application, as Server-Sent Events: one plain HTTP
 * response that stays open, which a read-only key may hold too.
 *
 * A session's stream carries its stored sequence numbers as event ids, so a
 * client that reconnects with `Last-Event-ID` misses nothing. A wider stream
 * covers many logs with a numbering each, so it is live only.
 */

const HEARTBEAT_MS = 15_000;
/** How often an open stream asks again whether its key works and what it may watch. */
const RECHECK_MS = 30_000;
/** A client this far behind is dropped: it reconnects and resumes, rather than growing here. */
const MAX_UNSENT_BYTES = 4 * 1024 * 1024;
const REPLAY_PAGE = 500;
const MAX_BUFFERED = 10_000;
export const MAX_STREAMS_PER_CALLER = 10;

/** What somebody is typing or looking at: chatter between open tabs, never an application's business. */
const PRIVATE: ReadonlySet<DomainEventType> = new Set(["composer.changed", "presence.changed", "terminal.output", "terminal.closed"]);

export interface StreamScope {
  userId: string;
  /** The key or sign-in the stream was opened with: closing it closes the stream. */
  sessionId: string;
  /** One session, or null. */
  threadId: string | null;
  /** The projects watched now; asked again while the stream is open. Empty for one session that may no longer be opened. */
  projects(): Promise<readonly string[]>;
  /** Event types, `agent.*` for a group; null for all. */
  types: readonly string[] | null;
  /** For one session: send what followed this sequence number first. */
  after: number | null;
}

export interface EventStreamDeps {
  bus: Pick<EventBus, "subscribe">;
  sessions: Pick<PublicSessions, "events">;
  /** Whether a key or sign-in still works. */
  active(sessionId: string): Promise<boolean>;
  heartbeatMs?: number;
  recheckMs?: number;
}

interface Stream {
  sessionId: string;
  close(): void;
}

export class EventStreams {
  readonly #open = new Set<Stream>();

  constructor(private readonly deps: EventStreamDeps) {}

  /** Whether the key or sign-in already holds as many streams as it may. */
  full(sessionId: string): boolean {
    let held = 0;
    for (const stream of this.#open) if (stream.sessionId === sessionId) held++;
    return held >= MAX_STREAMS_PER_CALLER;
  }

  /** Closes what an ended key or sign-in had open. */
  closeSessions(sessionIds: readonly string[]): void {
    for (const stream of [...this.#open]) if (sessionIds.includes(stream.sessionId)) stream.close();
  }

  closeAll(): void {
    for (const stream of [...this.#open]) stream.close();
  }

  /** Answers with the stream. Returns once it has started; it goes on until either side closes it. */
  async open(res: ServerResponse, scope: StreamScope): Promise<void> {
    const subscriptions = new Map<string, () => void>();
    let closed = false;
    let timers: NodeJS.Timeout[] = [];
    const stream: Stream = {
      sessionId: scope.sessionId,
      close: () => {
        if (closed) return;
        closed = true;
        this.#open.delete(stream);
        for (const timer of timers) clearInterval(timer);
        timers = [];
        for (const stop of subscriptions.values()) stop();
        subscriptions.clear();
        res.end();
      },
    };
    this.#open.add(stream);
    res.on("close", stream.close);
    res.on("error", stream.close);

    const write = (text: string) => {
      if (closed) return;
      res.write(text);
      if (res.writableLength > MAX_UNSENT_BYTES) {
        stream.close();
        res.destroy();
      }
    };
    const wanted = (type: string) =>
      !PRIVATE.has(type as DomainEventType) &&
      (!scope.types || scope.types.some((want) => want === type || (want.endsWith(".*") && type.startsWith(want.slice(0, -1)))));
    const send = (item: { seq: number | null; at: string; projectId: string; sessionId: string | null; event: { type: string } }) => {
      if (!wanted(item.event.type)) return;
      const id = scope.threadId && item.seq !== null ? `id: ${item.seq}\n` : "";
      write(`${id}event: ${item.event.type}\ndata: ${JSON.stringify(item)}\n\n`);
    };

    // What happens while the past is being sent waits here, so nothing is missed between the two.
    let buffered: Publication[] | null = scope.threadId && scope.after !== null ? [] : null;
    let sent = scope.after ?? -1;
    const deliver = ({ seq, projectId, threadId, event }: Publication) => {
      if (scope.threadId && seq !== null) {
        if (seq <= sent) return;
        sent = seq;
      }
      send({ seq, at: new Date().toISOString(), projectId, sessionId: threadId, event });
    };
    const listener = (publication: Publication) => {
      if (!buffered) return deliver(publication);
      buffered.push(publication);
      if (buffered.length > MAX_BUFFERED) stream.close();
    };

    /** Watches exactly what the person may see now; false when a session's stream has nothing left to watch. */
    const follow = async (): Promise<boolean> => {
      const projects = await scope.projects();
      if (closed) return false;
      const topics = new Map<string, Topic>();
      if (scope.threadId) {
        if (projects.length === 0) return false;
        topics.set(scope.threadId, { name: "thread", threadId: scope.threadId });
      } else {
        for (const projectId of projects) topics.set(projectId, { name: "project", projectId });
      }
      for (const [key, stop] of subscriptions) {
        if (topics.has(key)) continue;
        stop();
        subscriptions.delete(key);
      }
      for (const [key, topic] of topics) if (!subscriptions.has(key)) subscriptions.set(key, this.deps.bus.subscribe(topic, listener));
      return true;
    };

    try {
      if (!(await follow())) return stream.close();
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store, no-transform",
        connection: "keep-alive",
        // A proxy that buffers would hold events back until its buffer filled.
        "x-accel-buffering": "no",
      });
      write("retry: 3000\n: connected\n\n");
      timers.push(setInterval(() => write(": ping\n\n"), this.deps.heartbeatMs ?? HEARTBEAT_MS));
      timers.push(
        setInterval(() => {
          void (async () => {
            if (!(await this.deps.active(scope.sessionId)) || !(await follow())) stream.close();
          })().catch(stream.close);
        }, this.deps.recheckMs ?? RECHECK_MS),
      );
      if (scope.threadId && scope.after !== null) {
        for (let more = true; more && !closed; ) {
          const page = await this.deps.sessions.events(scope.threadId, { after: sent, limit: REPLAY_PAGE });
          for (const item of page.events) {
            send(item);
            sent = item.seq;
          }
          more = page.hasMore;
          if (more && res.writableNeedDrain) await drained(res);
        }
        const waiting = buffered ?? [];
        buffered = null;
        for (const publication of waiting) deliver(publication);
      }
    } catch (error) {
      stream.close();
      throw error;
    }
  }
}

function drained(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.on("drain", done);
    res.on("close", done);
  });
}
