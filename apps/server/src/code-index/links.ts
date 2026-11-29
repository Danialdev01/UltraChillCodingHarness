import type { CodeLink, CodeLinkEnd } from "@ucch/protocol";
import type { CbmToolResult } from "./cbm-client.js";
import { isObject, num, parseJson, str, tableRows, type Row } from "./cbm-json.js";
import { PathGuard } from "./paths.js";

/**
 * A workspace's cross-project links (plan7 §5, §7), read from the CROSS_*
 * edges CBM's `cross-repo-intelligence` wrote into each project's graph.
 *
 * Each link is written twice, once into each project's database: from the
 * caller to the route it calls in the client's graph, from the handler to
 * the route it serves in the server's. Every edge carries the other end's
 * project, function and file. The two halves are paired here, and a side
 * is the server's when its node `HANDLES` (or `LISTENS_ON`) the route.
 *
 * Only the workspace's own projects are asked, and an edge whose other end
 * is in a project outside the workspace is dropped, whatever CBM linked.
 */

export const CROSS_EDGE_TYPES = [
  "CROSS_HTTP_CALLS",
  "CROSS_ASYNC_CALLS",
  "CROSS_CHANNEL",
  "CROSS_GRPC_CALLS",
  "CROSS_GRAPHQL_CALLS",
  "CROSS_TRPC_CALLS",
] as const;

/** Edges a server-side node has to the route or channel it serves. */
const SERVING_EDGES = ["HANDLES", "LISTENS_ON"] as const;

export interface LinkProject {
  id: string;
  name: string;
  hash: string;
  cbmName: string;
  rootPath: string;
}

export type CbmCall = (name: string, args: Record<string, unknown>) => Promise<CbmToolResult>;

const QUERY_ROWS = 2_000;

/** One `query_graph` read, as rows of `{column: value}`. Empty on an error. */
async function cypher(call: CbmCall, project: string, query: string): Promise<Row[]> {
  const result = await call("query_graph", { project, query, format: "json", max_rows: QUERY_ROWS });
  if (result.isError) return [];
  return tableRows(parseJson(result.text));
}

interface Half {
  kind: string;
  contract: string;
  /** The end in the project whose graph this edge is in: complete. */
  here: CodeLinkEnd;
  /** The other end, as the edge's properties name it: no line. */
  there: CodeLinkEnd;
  serverSide: boolean;
}

function contractOf(kind: string, props: Record<string, unknown>): string {
  const method = str(props.method);
  const target =
    str(props.url_path) ?? str(props.channel) ?? str(props.topic) ?? str(props.service) ?? str(props.operation) ?? str(props.procedure);
  const label = [method, target].filter(Boolean).join(" ");
  return label || kind.replace(/^CROSS_/, "").toLowerCase();
}

/** The links among `projects`, at most `limit`. */
export async function queryLinks(
  call: CbmCall,
  projects: readonly LinkProject[],
  options: { limit?: number } = {},
): Promise<{ links: CodeLink[]; truncated: boolean }> {
  const byCbm = new Map(projects.map((project) => [project.cbmName, project]));
  const halves: Half[] = [];
  for (const project of projects) {
    const guard = new PathGuard(project.rootPath);
    const serving = new Set<string>();
    for (const edge of SERVING_EDGES) {
      for (const row of await cypher(call, project.cbmName, `MATCH (a)-[h:${edge}]->(b) RETURN a.qualified_name, b.qualified_name LIMIT ${QUERY_ROWS}`)) {
        serving.add(`${row["a.qualified_name"]}\u0000${row["b.qualified_name"]}`);
      }
    }
    for (const kind of CROSS_EDGE_TYPES) {
      const rows = await cypher(
        call,
        project.cbmName,
        `MATCH (a)-[r:${kind}]->(b) RETURN a.qualified_name, a.name, a.file_path, a.start_line, b.qualified_name, r LIMIT ${QUERY_ROWS}`,
      );
      for (const row of rows) {
        const props = parseJson(String(row.r ?? ""));
        if (!isObject(props)) continue;
        const other = byCbm.get(String(props.target_project ?? ""));
        // The other end must be one of this workspace's projects.
        if (!other || other.id === project.id) continue;
        const hereFile = guard.relative(String(row["a.file_path"] ?? ""));
        const thereFile = new PathGuard(other.rootPath).relative(String(props.target_file ?? ""));
        if (!hereFile || !thereFile) continue;
        const here: CodeLinkEnd = {
          projectId: project.id,
          projectName: project.name,
          projectHash: project.hash,
          file: hereFile,
          line: num(row["a.start_line"]),
          symbol: str(row["a.qualified_name"]) ?? str(row["a.name"]) ?? "?",
        };
        const there: CodeLinkEnd = {
          projectId: other.id,
          projectName: other.name,
          projectHash: other.hash,
          file: thereFile,
          line: null,
          symbol: str(props.target_function) ?? "?",
        };
        halves.push({
          kind,
          contract: contractOf(kind, props),
          here,
          there,
          serverSide: serving.has(`${row["a.qualified_name"]}\u0000${row["b.qualified_name"]}`),
        });
      }
    }
  }

  // Pair the halves: one link per caller, handler and contract.
  const shortName = (end: CodeLinkEnd) => end.symbol.split(".").pop() ?? end.symbol;
  const endKey = (end: CodeLinkEnd) => `${end.projectId}\u0000${end.file}\u0000${shortName(end)}`;
  const merged = new Map<string, CodeLink>();
  for (const half of halves) {
    const [from, to] = half.serverSide ? [half.there, half.here] : [half.here, half.there];
    const ends = [endKey(from), endKey(to)];
    const key = `${half.kind}\u0000${half.contract}\u0000${ends.join("\u0001")}`;
    // A half from the other side has its ends the other way round when the
    // side could not be told: look under both orders.
    const reverse = `${half.kind}\u0000${half.contract}\u0000${[...ends].reverse().join("\u0001")}`;
    const existing = merged.get(key) ?? merged.get(reverse);
    if (!existing) {
      merged.set(key, { kind: half.kind, contract: half.contract, from: { ...from }, to: { ...to } });
      continue;
    }
    // Fill in what this half knows exactly: its own end's line and full name.
    for (const end of [existing.from, existing.to]) {
      if (endKey(end) === endKey(half.here)) {
        end.line ??= half.here.line;
        if (end.symbol.length < half.here.symbol.length) end.symbol = half.here.symbol;
      }
    }
  }
  const all = [...merged.values()].sort(
    (a, b) => a.contract.localeCompare(b.contract) || a.from.projectName.localeCompare(b.from.projectName) || a.from.file.localeCompare(b.from.file),
  );
  const limit = options.limit ?? all.length;
  return { links: all.slice(0, limit), truncated: all.length > limit };
}
