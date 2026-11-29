/**
 * Reading what CBM answers with `format: "json"` (v0.12.1). Its JSON is
 * its compact tree serialized: tables are `cols` (or `columns`, from
 * `query_graph`) beside arrays of column-ordered rows, and search and
 * trace rows sit in `groups` that share a `qn_prefix` (and, for search, a
 * `file`): a row's qualified name is `qn_prefix + "." + name`, or `name`
 * when the prefix is empty.
 *
 * Read defensively: a field CBM renames or drops in a later release gives
 * a shorter answer, never a crash or an unfiltered path.
 */

export type JsonObject = Record<string, unknown>;
export type Row = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** CBM's text as JSON, or null when it is not JSON (a plain-text error). */
export function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function columnsOf(table: JsonObject): string[] | null {
  const cols = Array.isArray(table.cols) ? table.cols : Array.isArray(table.columns) ? table.columns : null;
  return cols && cols.every((c) => typeof c === "string") ? (cols as string[]) : null;
}

/** The rows of one table object, each as `{column: value}`, groups' prefix and file applied. */
export function tableRows(table: unknown): Row[] {
  if (!isObject(table)) return [];
  const cols = columnsOf(table);
  if (!cols) return [];
  const out: Row[] = [];
  const toRow = (cells: unknown[], context: Row): Row => {
    const row: Row = { ...context };
    cols.forEach((column, i) => {
      row[column] = cells[i];
    });
    if (typeof context.qn_prefix === "string" && typeof row.name === "string" && row.qn === undefined) {
      row.qn = context.qn_prefix ? `${context.qn_prefix}.${row.name}` : row.name;
    }
    return row;
  };
  for (const [key, value] of Object.entries(table)) {
    if (key === "cols" || key === "columns" || key === "groups" || !Array.isArray(value) || value.length === 0) continue;
    if (!value.every(Array.isArray)) continue;
    for (const cells of value as unknown[][]) out.push(toRow(cells, {}));
  }
  if (Array.isArray(table.groups)) {
    for (const group of table.groups) {
      if (!isObject(group) || !Array.isArray(group.rows)) continue;
      const context: Row = { qn_prefix: typeof group.qn_prefix === "string" ? group.qn_prefix : "" };
      if (typeof group.file === "string") context.file = group.file;
      for (const cells of group.rows) if (Array.isArray(cells)) out.push(toRow(cells, context));
    }
  }
  return out;
}

/** Every table under `value`, by the key it sits under ("" for the root), at most a few levels down. */
export function findTables(value: unknown, depth = 4, key = ""): { key: string; rows: Row[] }[] {
  if (!isObject(value) || depth < 0) return [];
  const found: { key: string; rows: Row[] }[] = [];
  if (columnsOf(value)) found.push({ key, rows: tableRows(value) });
  for (const [child, inner] of Object.entries(value)) {
    if (isObject(inner)) found.push(...findTables(inner, depth - 1, child));
  }
  return found;
}

/** A row's start line, from `lines` ("12-30", "12") or `line`/`start_line`. */
export function startLine(row: Row): number | null {
  for (const key of ["start_line", "line"]) {
    const value = row[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
    if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  }
  if (typeof row.lines === "string") {
    const match = /^(\d+)/.exec(row.lines);
    if (match) return Number(match[1]);
  }
  return null;
}

export function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return null;
}

/**
 * A CBM error result: its JSON when it gave some (`resource_limit_exceeded`
 * and the like), its first line as the message, and whether trying again
 * later could help.
 */
export function cbmError(text: string): { message: string; detail: unknown; retryable: boolean } {
  const json = parseJson(text);
  const detail = isObject(json) ? json : null;
  const message =
    (detail && (str(detail.message) ?? str(detail.error))) || text.trim().split("\n")[0]?.slice(0, 300) || "the code index gave no reason";
  // CBM marks a resource limit retryable, but the same repository fails the
  // same limit every time until the limit changes: that is final here.
  const limit = detail?.code === "resource_limit_exceeded";
  const transient = /job limit reached|still being cancelled|retry .*shortly|busy|timed out|temporar/i.test(message);
  return { message, detail: detail ?? { message }, retryable: !limit && (detail?.retryable === true || transient) };
}
