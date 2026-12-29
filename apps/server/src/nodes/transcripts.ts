import { join } from "node:path";
import { LOCAL_NODE_ID, NODE_FEATURES } from "@ucch/protocol";
import { movableTranscript, packTranscript, unpackTranscript } from "@ucch/providers/cli-transcripts";
import { toNodePaths } from "@ucch/workspace-fs";
import type { NodeRegistry } from "./registry.js";
import { NodeOfflineError } from "./storage.js";

/** A CLI session, and the login folder its transcript is kept beside. */
export interface CliSession {
  subject: string;
  provider: string;
  /** The login's folder under `CREDS_ROOT/<subject>`. */
  dirName: string;
  sessionId: string;
}

async function* after(first: Buffer, rest: AsyncIterator<Buffer>): AsyncIterable<Buffer> {
  yield first;
  for (let next = await rest.next(); !next.done; next = await rest.next()) yield next.value;
}

/**
 * Copies the transcript a CLI keeps of a session to another server, where
 * the same CLI resumes it (plan17 Phase 7). False when there is none, when it
 * is too large, or when that CLI's cannot be copied: the session then goes on
 * from a recap, which the next turn writes.
 */
export async function copyTranscript(options: { registry: NodeRegistry; credsRoot: string; workspaceRoot: string }, session: CliSession, tree: string, from: string, to: string): Promise<boolean> {
  if (!movableTranscript(session.provider)) return false;
  const home = join(options.credsRoot, session.subject, session.dirName);
  const params = { ...session, cwd: toNodePaths(tree, options.workspaceRoot) };
  const channelOf = (nodeId: string) => {
    const channel = options.registry.channel(nodeId);
    if (!channel) throw new NodeOfflineError(nodeId);
    return options.registry.has(nodeId, NODE_FEATURES.transcript) ? channel : null;
  };

  let stream: AsyncIterable<Buffer>;
  let read: Promise<unknown> = Promise.resolve();
  if (from === LOCAL_NODE_ID) {
    const packed = await packTranscript(home, session.provider, session.sessionId, tree);
    if (!packed) return false;
    stream = packed.stream;
  } else {
    const channel = channelOf(from);
    if (!channel) return false;
    const call = channel.open("transcript.get", params, { deadlineMs: 0 });
    read = call.result;
    read.catch(() => {});
    const chunks = call.out[Symbol.asyncIterator]();
    const first = await chunks.next();
    if (first.done) {
      await read;
      return false;
    }
    stream = after(first.value, chunks);
  }

  if (to === LOCAL_NODE_ID) {
    const { files } = await unpackTranscript(home, session.provider, session.sessionId, tree, stream);
    await read;
    return files > 0;
  }
  const channel = channelOf(to);
  if (!channel) return false;
  const call = channel.open("transcript.put", params, { deadlineMs: 0 });
  const send = (async () => {
    try {
      for await (const chunk of stream) await call.input.write(chunk);
      await read;
    } finally {
      call.input.end();
    }
  })();
  const [{ files }] = await Promise.all([call.result, send]);
  return files > 0;
}
