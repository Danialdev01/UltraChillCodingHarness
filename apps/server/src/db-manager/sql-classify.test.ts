import { describe, expect, it } from "vitest";
import { classifySql, isRead } from "./sql-classify.js";

describe("classifySql", () => {
  const reads = [
    "SELECT * FROM users",
    "select id, name from users where name = 'update me' order by id desc",
    "SHOW TABLES",
    "SHOW CREATE TABLE users",
    "DESCRIBE users",
    "EXPLAIN SELECT 1",
    "WITH t AS (SELECT 1 AS x) SELECT x FROM t",
    "-- delete everything\nSELECT 1",
    'SELECT "delete" FROM t',
  ];
  for (const sql of reads) {
    it(`reads: ${sql.replace(/\n/g, " ")}`, () => {
      expect(classifySql(sql, "postgresql").write).toBe(false);
    });
  }

  const writes = [
    "INSERT INTO users (name) VALUES ('a')",
    "UPDATE users SET name = 'b'",
    "DELETE FROM users",
    "DROP TABLE users",
    "CREATE TABLE t (id int)",
    "TRUNCATE users",
    "SELECT * INTO backup FROM users",
    "SELECT * FROM users FOR UPDATE",
    "EXPLAIN ANALYZE DELETE FROM users",
    "EXPLAIN (ANALYZE) SELECT 1",
    "WITH gone AS (DELETE FROM users RETURNING *) SELECT * FROM gone",
    "SELECT nextval('seq')",
    "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE",
    "BEGIN",
    "",
    "   -- only a comment",
  ];
  for (const sql of writes) {
    it(`writes: ${JSON.stringify(sql)}`, () => {
      expect(classifySql(sql, "postgresql").write).toBe(true);
    });
  }

  it("treats a batch with one write as a write", () => {
    const result = classifySql("SELECT 1; DELETE FROM users", "postgresql");
    expect(result.statements).toHaveLength(2);
    expect(result.write).toBe(true);
  });

  it("ignores keywords in dollar-quoted bodies and mysql strings", () => {
    expect(isRead("SELECT $body$ drop table x $body$", "postgresql")).toBe(true);
    expect(isRead("SELECT 'it\\'s delete' FROM t # update\n", "mysql")).toBe(true);
    expect(isRead("SELECT * FROM t LOCK IN SHARE MODE", "mysql")).toBe(false);
  });

  it("refuses what it cannot split", () => {
    expect(classifySql("DELIMITER //\nSELECT 1//", "mysql").write).toBe(true);
  });
});
