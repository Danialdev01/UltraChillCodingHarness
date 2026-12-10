import type { DatabaseEngine } from "@ucch/protocol";
import { splitStatements } from "./sql-split.js";

/**
 * Whether an agent's SQL only reads, and so may run without asking.
 *
 * Deliberately conservative: a statement is a read only when it starts with
 * a keyword that reads (SELECT, SHOW, EXPLAIN, DESCRIBE, ...) and holds
 * nothing that writes (SELECT ... INTO, FOR UPDATE, a data-changing CTE,
 * EXPLAIN ANALYZE, which runs the statement). Anything else -- unknown,
 * empty, unparseable -- is a write and needs a person's approval. Reads
 * also run in a read-only session (`SqlRunOpts.readOnly`), so the database
 * refuses whatever this misses.
 */
export interface SqlClassification {
  statements: string[];
  /** True when any statement may change something. */
  write: boolean;
}

const READ_STARTS = new Set(["SELECT", "SHOW", "EXPLAIN", "DESCRIBE", "DESC", "TABLE", "VALUES", "WITH"]);
const WRITE_WORDS = /\b(INSERT|UPDATE|DELETE|MERGE|UPSERT|REPLACE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|CALL|DO|COPY|LOCK|SET|INTO|ANALYZE|ANALYSE|NEXTVAL|SETVAL)\b/;

export function classifySql(text: string, engine: DatabaseEngine): SqlClassification {
  let statements: string[];
  try {
    statements = splitStatements(text, engine);
  } catch {
    return { statements: [text], write: true };
  }
  if (statements.length === 0) return { statements, write: true };
  return { statements, write: statements.some((statement) => !isRead(statement, engine)) };
}

export function isRead(statement: string, engine: DatabaseEngine): boolean {
  const code = stripLiterals(statement, engine).toUpperCase().trim();
  const first = /^[A-Z]+/.exec(code)?.[0];
  if (!first || !READ_STARTS.has(first)) return false;
  // SHOW and DESCRIBE only report (`SHOW CREATE TABLE` names CREATE but
  // creates nothing). EXPLAIN plans without running, unless it analyzes.
  if (first === "SHOW" || first === "DESCRIBE" || first === "DESC") return true;
  if (first === "EXPLAIN") return !/\bANALY[SZ]E\b/.test(code);
  // Locking reads and anything naming a write keyword outside a literal.
  if (/\bFOR\s+(UPDATE|SHARE|NO\s+KEY\s+UPDATE|KEY\s+SHARE)\b/.test(code)) return false;
  if (/\bLOCK\s+IN\s+SHARE\s+MODE\b/.test(code)) return false;
  return !WRITE_WORDS.test(code);
}

/**
 * The statement with comments removed and every string, quoted name and
 * dollar-quoted body blanked to `''`, so a keyword inside a value or a
 * column called "update" is not taken for one.
 */
export function stripLiterals(statement: string, engine: DatabaseEngine): string {
  let out = "";
  let i = 0;
  const n = statement.length;
  while (i < n) {
    const c = statement[i]!;
    const next = statement[i + 1];
    if (c === "-" && next === "-") {
      const end = statement.indexOf("\n", i);
      i = end === -1 ? n : end;
      out += " ";
      continue;
    }
    if (c === "#" && engine === "mysql") {
      const end = statement.indexOf("\n", i);
      i = end === -1 ? n : end;
      out += " ";
      continue;
    }
    if (c === "/" && next === "*") {
      const end = statement.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      out += " ";
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      while (j < n) {
        const d = statement[j]!;
        if (d === "\\" && engine === "mysql") {
          j += 2;
          continue;
        }
        if (d === c) {
          if (statement[j + 1] === c) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      i = j + 1;
      out += " '' ";
      continue;
    }
    if (c === "$" && engine === "postgresql") {
      const tag = /^\$[A-Za-z_]*\$/.exec(statement.slice(i))?.[0];
      if (tag) {
        const end = statement.indexOf(tag, i + tag.length);
        i = end === -1 ? n : end + tag.length;
        out += " '' ";
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}
