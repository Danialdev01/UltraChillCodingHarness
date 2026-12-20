import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { prepareDatabase } from "./database-template.js";

it("seeds only an absent database and leaves older layers usable", async () => {
  const root = await mkdtemp(join(tmpdir(), "ucch-seed-"));
  const db = join(root, "db");
  const source = join(root, "db-template");
  try {
    await prepareDatabase(root, db);
    expect(await readdir(root)).toEqual([]);
    await mkdir(source);
    await writeFile(join(source, "PG_VERSION"), "17");
    await prepareDatabase(root, db);
    expect(await readFile(join(db, "PG_VERSION"), "utf8")).toBe("17");
    await writeFile(join(db, "PG_VERSION"), "existing");
    await prepareDatabase(root, db);
    expect(await readFile(join(db, "PG_VERSION"), "utf8")).toBe("existing");
    expect(await readFile(join(source, "PG_VERSION"), "utf8")).toBe("17");
    expect((await readdir(root)).sort()).toEqual(["db", "db-template"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
