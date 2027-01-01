import { describe, expect, it } from "vitest"

import { formatSql } from "./sql-format"

describe("formatSql", () => {
  it("puts each clause on its line", () => {
    expect(formatSql("select a, count(*) from t left join u on t.id=u.id where a = 1 and b in (1,2) group by a order by a desc limit 5;")).toBe(
      ["SELECT a, count(*)", "FROM t", "LEFT JOIN u ON t.id = u.id", "WHERE a = 1", "  AND b IN (1, 2)", "GROUP BY a", "ORDER BY a DESC", "LIMIT 5;"].join("\n"),
    )
  })
  it("leaves strings, quoted names and comments alone", () => {
    const sql = "select 'from  where', `select`, \"Order By\" from t -- and so on\nwhere x = 'it''s'"
    const out = formatSql(sql)
    for (const part of ["'from  where'", "`select`", '"Order By"', "-- and so on\n", "'it''s'"]) expect(out).toContain(part)
  })
  it("keeps BETWEEN on one line and is stable", () => {
    const once = formatSql("select * from t where a between 1 and 2 and b=3")
    expect(once).toContain("a BETWEEN 1 AND 2\n  AND b = 3")
    expect(formatSql(once)).toBe(once)
  })
  it("does not touch a routine", () => {
    const sql = "create procedure p() begin select 1; end"
    expect(formatSql(sql)).toBe(sql)
  })
})
