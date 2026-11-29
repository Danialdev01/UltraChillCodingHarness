/**
 * `/export-chat`: the session as a Markdown file, saved to the computer.
 *
 * The server writes the file (`GET .../threads/:id/export`) -- every event of
 * the session's log and every subagent session under it -- and names it
 * `{session name}-{session id}-{date}.md`.
 */
export async function downloadChatExport(projectHash: string, threadId: string): Promise<string> {
  const response = await fetch(`/api/projects/${encodeURIComponent(projectHash)}/threads/${encodeURIComponent(threadId)}/export`, {
    credentials: "same-origin",
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ? `Could not export the chat: ${body.error}` : `Could not export the chat (${response.status}).`);
  }
  const name = exportName(response.headers.get("content-disposition")) ?? `session-${threadId}.md`;
  const url = URL.createObjectURL(await response.blob());
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
  } finally {
    // After the click has handed the file to the browser.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
  return name;
}

/** The file name a `content-disposition: attachment; filename="..."` gives. */
export function exportName(disposition: string | null): string | null {
  const match = disposition ? /filename="([^"]+)"/.exec(disposition) : null;
  return match?.[1] ?? null;
}
