/**
 * Lays a statement out a clause to a line, keywords in capitals. Only
 * spacing and the case of keywords change: strings, quoted names and
 * comments are carried over untouched, so it means what it meant.
 */
const BREAK_BEFORE = [
  "SELECT", "FROM", "WHERE", "GROUP BY", "ORDER BY", "HAVING", "LIMIT", "OFFSET", "UNION ALL", "UNION", "VALUES", "SET", "RETURNING",
  "LEFT OUTER JOIN", "RIGHT OUTER JOIN", "FULL OUTER JOIN", "LEFT JOIN", "RIGHT JOIN", "INNER JOIN", "CROSS JOIN", "FULL JOIN", "JOIN",
]
const INDENTED = ["AND", "OR"]
const KEYWORDS = new Set(
  (BREAK_BEFORE.join(" ") + " AND OR ON AS IN IS NOT NULL LIKE ILIKE BETWEEN EXISTS DISTINCT ALL ANY CASE WHEN THEN ELSE END ASC DESC INSERT INTO UPDATE DELETE CREATE ALTER DROP TABLE VIEW INDEX WITH USING EXPLAIN TRUE FALSE INTERVAL").split(" "),
)
const TOKEN = /--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|`(?:[^`]|``)*`|\$(\w*)\$[\s\S]*?\$\1\$|[A-Za-z_]\w*|\d+(?:\.\d+)?|<=>|->>|->|::|<=|>=|<>|!=|\|\||&&|:=|\s+|[\s\S]/g

/** Bodies of routines and triggers have a shape of their own; those are left alone. */
const HAS_BODY = /\b(?:BEGIN|DELIMITER|LANGUAGE)\b/i

export function formatSql(sql: string): string {
  if (HAS_BODY.test(sql)) return sql
  const tokens = (sql.match(TOKEN) ?? []).filter((t) => !/^\s+$/.test(t))
  let out = ""
  let depth = 0
  // Inside BETWEEN, the next AND joins its two ends and is not a condition.
  let between = 0
  const words = (i: number, n: number) => tokens.slice(i, i + n).join(" ").toUpperCase()
  const line = (indent: number) => {
    out = out.trimEnd()
    if (out) out += `\n${"  ".repeat(indent)}`
  }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    const upper = token.toUpperCase()
    const clause = BREAK_BEFORE.find((c) => words(i, c.split(" ").length) === c)
    if (clause && !out.endsWith(".")) {
      // `SET` and `VALUES` are also words inside other clauses, where they follow a bracket.
      if (!out.endsWith("(")) line(depth)
      out += `${clause} `
      i += clause.split(" ").length - 1
      continue
    }
    if (upper === "BETWEEN") between++
    if (INDENTED.includes(upper)) {
      if (upper === "AND" && between > 0) between--
      else line(depth + 1)
    }
    if (token === "(") {
      depth++
      // A call hugs its bracket, `IN (` and the like do not.
      const previous = tokens[i - 1]
      if (previous && /^[\w`"]/.test(previous) && !KEYWORDS.has(previous.toUpperCase())) out = out.trimEnd()
      out += "("
      continue
    }
    if (token === ")") depth = Math.max(0, depth - 1)
    if ([")", ",", ".", ";", "::"].includes(token)) out = out.trimEnd()
    if (/^(--|#)/.test(token)) out += `${token}\n${"  ".repeat(depth)}`
    else if (token === ".") out += "."
    else if (token === "::") out += "::"
    else if (token === ";") out += i === tokens.length - 1 ? ";" : ";\n\n"
    else out += `${KEYWORDS.has(upper) && !out.endsWith(".") ? upper : token} `
  }
  return out.trim()
}
