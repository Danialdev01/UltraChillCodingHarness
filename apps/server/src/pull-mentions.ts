import type { PullComment, PullDetail } from "./git-hosts/pulls.js";

/** At most this many pull requests are read for one message. */
export const MAX_PULL_REFS = 5;

/**
 * The pull requests a message names: `#123` at the start of a word, outside
 * code. An anchor (`page#12`), an HTML entity (`&#12;`) or a colour
 * (`#123abc`) is not one.
 */
export function pullRefsOf(text: string): number[] {
  const prose = text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
  const found = new Set<number>();
  for (const match of prose.matchAll(/(?<![\w/&#])#(\d{1,7})(?![\w-])/g)) {
    const n = Number(match[1]);
    if (n > 0) found.add(n);
    if (found.size >= MAX_PULL_REFS) break;
  }
  return [...found];
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** One pull request as the agent is handed it. */
export function describePull(pull: PullDetail, comments: readonly PullComment[]): string {
  const lines = [
    `#${pull.number} ${JSON.stringify(pull.title)} -- ${pull.draft && pull.state === "open" ? "draft" : pull.state}` +
      `${pull.author ? `, by ${pull.author}` : ""}; ${pull.head} → ${pull.base}${pull.url ? `; ${pull.url}` : ""}`,
  ];
  if (pull.body.trim()) lines.push(`Description:\n${clip(pull.body.trim(), 2_000)}`);
  if (pull.files.length > 0) {
    const shown = pull.files.slice(0, 60).map((f) => `- ${f.path} (${f.status}, +${f.additions} -${f.deletions})`);
    const more = pull.files.length - shown.length;
    lines.push(`Files changed (${pull.files.length}${pull.filesTruncated ? "+" : ""}):\n${shown.join("\n")}${more > 0 ? `\n- … ${more} more` : ""}`);
  }
  const recent = comments.slice(-5);
  if (recent.length > 0) {
    lines.push(
      `Latest comments:\n${recent
        .map((c) => `- ${c.author ?? "someone"}${c.path ? ` on ${c.path}${c.line ? `:${c.line}` : ""}` : ""}: ${clip(c.body.replace(/\s+/g, " ").trim(), 400)}`)
        .join("\n")}`,
    );
  }
  return lines.join("\n");
}

/** The block a turn's prompt carries for the pull requests its message names. */
export function pullRequestsBlock(repo: string, described: readonly string[]): string {
  return [
    "<pull-requests>",
    `The message refers to these pull requests on ${repo}. Their diffs are on the remote: fetch the head branch to read the code.`,
    "",
    described.join("\n\n"),
    "</pull-requests>",
  ].join("\n");
}
