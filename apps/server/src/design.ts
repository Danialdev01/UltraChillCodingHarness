import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DESIGN_DIR, DESIGN_EXT, DESIGN_RULES } from "@ucch/protocol";

/** The most designs a turn is told about by name. */
const MAX_LISTED = 30;

/**
 * The designs already in a worktree, by path, newest-named first is not
 * promised: sorted, so the text is the same from turn to turn. Only the
 * top of `designs/` and one folder down -- where the format puts them.
 */
export async function listDesigns(workspace: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    const entries = await readdir(join(workspace, dir), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = `${dir}/${entry.name}`;
      if (entry.isFile() && entry.name.endsWith(DESIGN_EXT)) found.push(path);
      else if (entry.isDirectory() && depth > 0 && !entry.name.startsWith(".")) await walk(path, depth - 1);
    }
  };
  await walk(DESIGN_DIR, 1);
  return found.sort();
}

/**
 * A design turn's message: what was asked, untouched and first, then the
 * Designer-mode rules and the designs there already are. Used for every
 * harness but the native loop, which carries the rules in its system prompt
 * (`designInstructions`).
 */
export function designPrompt(text: string, designs: readonly string[]): string {
  return `${text.trim()}\n\n---\n\n${designInstructions(designs)}`;
}

/** The rules, and the designs to pick up from when the message means one. */
export function designInstructions(designs: readonly string[]): string {
  if (designs.length === 0) return `${DESIGN_RULES}\n\nThere are no designs yet: start a new one.`;
  const shown = designs.slice(0, MAX_LISTED).map((path) => `- ${path}`);
  const more = designs.length > MAX_LISTED ? `\n- ...and ${designs.length - MAX_LISTED} more under ${DESIGN_DIR}/` : "";
  return `${DESIGN_RULES}\n\nDesigns already here (continue the one the message means; start a new file only for something new):\n${shown.join("\n")}${more}`;
}
