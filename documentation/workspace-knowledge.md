# Workspace knowledge: shared notes, and what agents can reach

The workspace **Knowledge** section (`/{ws}/knowledge`) holds what the whole workspace shares: company information, meeting notes, yearly targets, finance records. Every agent and sub-agent in the workspace knows what is there and can read, search and edit it, without the contents taking up its context window.

## The Knowledge section

| Route | What it shows |
| --- | --- |
| `/{ws}/knowledge` | **Notes**: the workspace's page tree and editor (the root page) |
| `/{ws}/knowledge/notes/{noteId}` | One page: the editor, its description for agents, and its backlinks |
| `/{ws}/knowledge/graph` | The link graph of every page, Obsidian-style |
| `/{ws}/knowledge/search` | Full search, with tags |
| `/{ws}/knowledge/bases` | Knowledge bases (uploaded documents), as before |

**Editor.** It is the same Notion-style Tiptap editor as a project's Knowledge tab, including co-editing, covers, icons, Mermaid and whiteboards. Two additions apply to project notes as well:

- `[[` opens a title picker and inserts a **wiki link**. A link to a page that does not exist yet is shown dashed, and clicking it creates the page. In Markdown it round-trips as `[[Title]]`.
- `#tag` in text is highlighted, and tags are indexed.

**Backlinks.** Under each page, **Linked mentions** lists the pages that link to it. **Unlinked mentions** lists pages that name it without linking.

**Graph.** Pages are nodes, and wiki or page links are edges. You can show tags as nodes, hide orphans, find a page, and zoom. Clicking a node opens that page.

**Search.** Search uses the full-text index (`tsvector`). Words match as prefixes. The query syntax:

- `"a phrase"` matches the exact phrase.
- `-word` excludes pages containing that word.
- `tag:#finance` matches pages with that tag.
- `path:Company` matches pages under that folder.
- `title:` searches titles only.

The parser is `packages/protocol/src/note-query.ts`. ⌘P / ⌘O opens the quick switcher.

**Permissions.** Members and owners edit (`project.write`). Viewers read (`workspace.view`). Anyone else gets a 404.

**Descriptions.** Each page and each Resources file has a one-line description, and that line is what agents see.

- A cheap model writes it 30 seconds after the last edit. Unchanged text is never summarised twice (`summary_hash`).
- When no model is configured, the first sentence is used instead.
- A line a person types (in the page's "Description for agents" field) is saved as `summary_source = 'user'` and is never overwritten.

## Storage

Migration `0052_workspace_notes.sql` makes these changes:

- `notes` now holds workspace pages as well as project pages. It gains `workspace_id`, and `project_id` becomes nullable. A check constraint requires exactly one of the two.
- `notes` gains `summary`, `summary_source`, `summary_hash`, and a generated `search_vector`.
- `note_links` records the links between pages. It is rewritten on every save, both from collab and from REST.
- `note_tags` records each page's tags.
- `resource_index` has one row per Resources file: its type, size, version, status (`pending | ready | failed | skipped`), the start of its text for search, its page count and its description.
  - The extracted text is cached at `WORKSPACE_ROOT/.resources-index/<ws>/`.
  - Resources routes update the index as files change. A reconcile pass also runs 20 seconds after boot and then every 15 minutes, to catch changes made to a bucket by other tools.

Workspace notes are not mirrored to disk. Agents reach them through the tools below.

## Agents

### The catalog

Every agent turn in the workspace carries a `<workspace_knowledge>` block (`apps/server/src/knowledge-catalog.ts`). It holds one line per item: a ref, the item's path, and its description. It is an index, not the contents.

```
wnote:1a2b3c4d · Company/Finance/2026 targets — Revenue, hiring and margin targets for 2026
res:workspace/reports/q3.pdf · PDF, 12 p, 2.3 MB — Q3 board report
kb:9f8e7d6c · Support (14 documents) — Product FAQ and macros
```

- **Size cap.** The block is at most 6 KB (about 1,500 tokens). When there is more than that, deep folders fold into one line, such as `Archive (+300 below)` or `res:workspace/finance/2026/ (+200 files)`, which `knowledge_list` opens.
- **Byte-stable.** Lines are ordered by path and hold no timestamps, so the cached prompt prefix survives.
- **Frozen per session.** A session keeps the catalog it started with. Later changes arrive on its next message as a `<workspace_knowledge_update>` line diff, so the system prompt never changes mid-session.
- **Where it goes.** In native turns it goes in the instructions. In Claude Code, Codex and OMP it goes in the fixed per-session prefix, together with `KNOWLEDGE_TOOLS_GUIDE`.
- **Project notes are not listed.** They are already reachable under `.agent/notes/`, and `knowledge_search scope=project_notes` finds them.

### Tools

| Tool | Kind | What it does |
| --- | --- | --- |
| `knowledge_list` | read | Opens a folded catalog line: a note's sub-pages, a Resources folder, or a knowledge base's documents |
| `knowledge_search` | read | One ranked search across workspace notes, project notes, Resources text and knowledge bases. Returns refs with short snippets, never whole documents |
| `knowledge_read` | read | Reads one item. A note comes back as Markdown with its links and backlinks. A file or document comes back as text, in slices (`offset` and `max_chars`, 8,000 characters by default; `pages: "3-5"` for a PDF). `info_only` returns only size, type, pages, outline and version |
| `note_write` | write | `create`, `append`, `replace` or `edit` (a unique find and replace) on a workspace or project note. It goes through the collab service, so open editors update live. A stale `if_updated_at` is refused |
| `resource_write` | write | `write` (create or overwrite a text file), `edit` (text files, and Word files through the doc kit with their formatting kept), `mkdir`, `move`, and `pull` (copy a file into the session's worktree). `if_match` refuses a stale write. There is no delete, and PDFs are read-only |

Refs: `wnote:<id>`, `pnote:<id>`, `res:<store>/<path>`, `kb:<base>/<doc>`.

- **Scope comes from the session.** The server (`apps/server/src/agent-knowledge.ts`) works out the workspace and the person from the session itself, never from an argument. A ref from another workspace is simply not found.
- **Permissions.** Reads need `workspace.view` and writes need `project.write`, both checked for the session's person. A read-only session (Reviewer, Council) gets the read tools only.
- **Approval.** Writes go through the session's normal approval. In Claude Code and Codex, the read tools are pre-approved under Normal and the write tools ask.
- **Every harness has the tools.** The native loop has them in `packages/agent/src/tools/knowledge.ts`, at the end of the registry so the cache order is kept. OMP has them as host tools. Claude Code and Codex have them through the MCP bridge (`packages/omp-bridge/src/tools/knowledge.ts`), answered over the scheduler socket.
- **Sub-agents** run the same turn code, so they get the catalog and the tools too.

## Tests

- **Unit:** `note-links`, `note-query`, `note-markdown`, `knowledge-summaries`, `knowledge-catalog`, `resource-index`, `agent-knowledge`, `workspace-notes-routes`, the tool registry gates in `packages/agent/src/tools/tools.test.ts`, and the context budget.
- **E2E:** `pnpm --filter @ucch/web e2e workspace-notes` creates two linked pages and checks the backlink, a graph click and `tag:` search, then deletes the pages. Against `next dev`, use `E2E_BASE_URL=http://localhost:3000`. On `127.0.0.1`, Next 16 blocks its dev resources and the page never hydrates.
