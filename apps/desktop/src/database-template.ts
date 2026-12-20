import { cp, mkdtemp, rename, rm, lstat } from "node:fs/promises";
import { dirname, join } from "node:path";

async function present(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The single-instance shell runs this before the API opens PGlite.
 * Old layers without a template still use normal first-boot migrations. */
export async function prepareDatabase(layer: string, db: string): Promise<void> {
  const source = join(layer, "db-template");
  if (await present(db) || !(await present(join(source, "PG_VERSION")))) return;
  const stage = await mkdtemp(join(dirname(db), ".ucch-init-"));
  try {
    await cp(source, stage, { recursive: true });
    if (!(await present(db))) await rename(stage, db);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
