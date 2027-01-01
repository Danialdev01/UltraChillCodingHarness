import { describe, expect, it } from "vitest";
import type { ColumnInfo, FilterOp, TableDetail } from "@ucch/protocol";
import { filterSql, orderSql, searchSql, whereSql } from "./filter-sql.js";

const column = (name: string, kind: ColumnInfo["kind"], primary = false): ColumnInfo => ({
  name,
  kind,
  type: kind,
  dataType: kind,
  nullable: true,
  default: null,
  primary,
  unique: false,
  autoincrement: false,
  generated: false,
  comment: null,
});
const detail: TableDetail = {
  name: "t",
  tableType: "table",
  columns: [column("id", "number", true), column("name", "text"), column("data", "json"), column("raw", "bytes")],
  primaryKey: ["id"],
  indexes: [],
  foreignKeys: [],
  transactional: true,
};
const filter = (engine: "mysql" | "postgresql", name: string, op: FilterOp, ...values: string[]) => filterSql(engine, detail.columns.find((c) => c.name === name)!, { column: name, op, values });

describe("grid filters as SQL", () => {
  it("quotes names and values the way each engine reads them", () => {
    const evil = "\\' OR 1=1 -- ";
    expect(filter("mysql", "name", "is", evil)).toContain("'\\\\");
    for (const engine of ["mysql", "postgresql"] as const) {
      // Whatever the spelling, the value stays one literal: no bare quote is left to end it.
      const sql = filter(engine, "name", "is", evil);
      const literal = sql.slice(sql.indexOf("= ") + 2).replace(/^E/, "");
      expect(literal).toMatch(engine === "mysql" ? /^'(?:[^'\\]|\\.|'')*'$/ : /^'(?:[^']|'')*'(?:::\w+)?$|^'(?:[^'\\]|\\.|'')*'$/);
    }
  });

  it("escapes wildcards, so a percent sign finds a percent sign", () => {
    expect(filter("mysql", "name", "contains", "50%_")).toMatch(/50\\+%\\+_/);
    expect(filter("postgresql", "name", "contains", "50%_")).toMatch(/50\\+%\\+_/);
  });

  it("refuses a filter with too few values or on a column that is not there", () => {
    expect(() => filter("mysql", "id", "between", "1")).toThrow(/two values/);
    expect(() => whereSql("mysql", detail, { filters: [{ column: "gone", op: "is", values: ["1"] }], match: "all" })).toThrow(/gone/);
  });

  it("joins conditions with the word asked for and keeps the search apart", () => {
    const scope = { filters: [{ column: "id", op: "gt" as const, values: ["1"] }, { column: "name", op: "is_null" as const, values: [] }], q: "x" };
    expect(whereSql("mysql", detail, { ...scope, match: "any" })).toMatch(/^ WHERE \(.* OR .*\) AND \(/);
    expect(whereSql("mysql", detail, { ...scope, match: "all" })).not.toMatch(/`id` > \S+ OR/);
  });

  it("refuses a second statement in a raw WHERE", () => {
    expect(() => whereSql("postgresql", detail, { filters: [], match: "all", where: "1=1; DROP TABLE t" })).toThrow(/one condition/);
  });

  it("searches for each word, leaving binary columns out", () => {
    const all = searchSql("postgresql", detail, "ann lee", "all");
    expect(all).toMatch(/ann.* AND .*lee/s);
    expect(searchSql("postgresql", detail, "ann lee", "any")).toMatch(/ann.* OR .*lee/s);
    expect(searchSql("mysql", detail, "ann lee")).toContain("ann lee");
    expect(all).not.toContain("raw");
  });

  it("ends every order with the primary key, once", () => {
    expect(orderSql("mysql", detail, [{ column: "name", dir: "desc" }])).toMatch(/`name` DESC.*`id`/i);
    expect(orderSql("mysql", detail, [{ column: "id", dir: "desc" }]).match(/`id`/g)).toHaveLength(1);
  });
});
