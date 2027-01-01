import { describe, expect, it } from "vitest"

import { buildSelect, type QueryField, type QuerySpec } from "./query-builder"

const field = (f: Partial<QueryField>): QueryField => ({ table: "orders", column: "id", show: true, fn: "", sort: "", op: "", value: "", ...f })
const spec = (s: Partial<QuerySpec>): QuerySpec => ({ from: "orders", joins: [], fields: [], match: "all", distinct: false, limit: null, ...s })

describe("buildSelect", () => {
  it("selects everything from one table", () => {
    expect(buildSelect("mysql", spec({ limit: 10 }))).toBe("SELECT *\nFROM `orders`\nLIMIT 10;")
  })
  it("names the table of each column once there are joins", () => {
    const sql = buildSelect("postgresql", spec({ joins: [{ table: "users", kind: "LEFT", left: { table: "orders", column: "user_id" }, right: "id" }], fields: [field({ table: "users", column: "name" })] }))
    expect(sql).toContain('SELECT "users"."name"')
    expect(sql).toContain('LEFT JOIN "users" ON "orders"."user_id" = "users"."id"')
  })
  it("groups by what is not summed, and filters sums with HAVING", () => {
    const sql = buildSelect("mysql", spec({ fields: [field({ column: "status", op: "<>", value: "void" }), field({ column: "total", fn: "SUM", op: ">", value: "5", sort: "desc" })] }))
    expect(sql).toBe("SELECT `status`, SUM(`total`)\nFROM `orders`\nWHERE `status` <> 'void'\nGROUP BY `status`\nHAVING SUM(`total`) > '5'\nORDER BY SUM(`total`) DESC;")
  })
  it("keeps values values", () => {
    const evil = field({ column: "note", op: "=", value: "\\' OR 1=1 -- " })
    expect(buildSelect("mysql", spec({ fields: [evil] }))).toContain("= '\\\\'' OR 1=1 -- '")
    expect(buildSelect("postgresql", spec({ fields: [evil] }))).toContain("= '\\'' OR 1=1 -- '")
    expect(buildSelect("postgresql", spec({ fields: [field({ column: "note", op: "contains", value: "5%" })] }))).toContain(`"note"::text ILIKE '%5\\%%'`)
  })
})
