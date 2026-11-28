# Plan 5: Workspace notes, an Obsidian-style graph and search, and agent access to all knowledge

## Context

The workspace **Knowledge** section (`/{ws}/knowledge`) holds only document-upload knowledge bases. The Notion-style Tiptap page tree exists only inside a project's **Knowledge** tab (`notes.project_id`). Teams want one shared place for company information, meeting notes, yearly targets, finance records and so on. It should edit like the project Knowledge tab, and it should have an Obsidian-style link graph and search.

Agents today cannot reach most of this:
- **Resources** are not exposed to agents at all.
- **Project notes** are reachable only through the `.agent/notes/*.md` mirror.
- **Knowledge bases** reach an agent only when a person picks them in the composer, and that pick is not passed on to sub-agents.

Every agent and sub-agent in a workspace should know what knowledge exists without spending its context window on it. The design: a **compact catalog** (ref + one-line description) goes in the prompt, plus a small set of **read, search and edit tools** the agent calls only when the task needs them.

Your decisions:
- Members edit workspace notes; viewers read them.
- Agents may read, search and **edit Resources in place**. Every write goes through the normal approval.
- One-line descriptions are written by a **cheap model** in the background. People can edit them. When no model is configured, the first sentence is used instead.

## 1. Data model (migration `0052_workspace_notes.sql`)

**Make `notes` cover workspace pages too** (`packages/db/src/schema.ts:827`). This reuses `note_ydocs`, the collab store, the ProseMirror-to-markdown conversion and the search text.
- Add `workspace_id uuid null` (FK to workspaces, cascade) and make `project_id` nullable.
- Add `CHECK (num_nonnulls(project_id, workspace_id) = 1)`.
- Add a partial unique root index `notes_workspace_root_idx ON (workspace_id) WHERE parent_id IS NULL`, and an index `(workspace_id, parent_id, position)`.
- Add `summary text`, `summary_source text` (`model | heuristic | user`) and `summary_hash text`. The hash lets an unchanged body skip re-summarising.
- Add `search_vector tsvector GENERATED ALWAYS AS (setweight(to_tsvector('simple', title),'A') || setweight(to_tsvector('simple', left(search_text, 200000)),'B')) STORED`, with a GIN index.
- Existing project queries already filter by `project_id`, so they will not see workspace rows. Check every `notes.projectId` call site anyway: the type becomes `string | null`.

**New table `note_links`** for the graph and backlinks:
- Columns: `source_id` (FK notes, cascade), `target_id` (FK notes, null when unresolved), `target_title`, `kind` (`wiki | page`).
- PK `(source_id, kind, coalesce(target_id::text, target_title))`, and an index on `target_id`.

**New table `note_tags`**: `(note_id, tag)`, with an index on `tag`.

**New table `resource_index`**, one row per indexed Resources file:
- Keys: `workspace_id`, `store_id`, `key`, unique on `(workspace_id, store_id, key)`.
- File state: `size`, `etag_or_mtime`, `media_type`, `status` (`pending | ready | failed | skipped`), `error`.
- Extracted text: `text_path` (cached extraction on disk), `text_chars`, `pages`, and `search_text` (first 200k characters).
- `search_vector` (generated, GIN), `summary`, `summary_source`, `summary_hash` and `indexed_at`.

## 2. Server: workspace notes API

- **Notes service.** Make `apps/server/src/notes.ts` take a scope, `{ projectId } | { workspaceId }`, instead of `projectId`. `search()` moves from `ILIKE` to `websearch_to_tsquery('simple', …)` plus `ts_rank` and `ts_headline`, with a title prefix match (`:*`) for typing as you go. The `snippetAround` fallback stays.
- **Routes.** Turn `apps/server/src/notes-routes.ts` into `registerNotesRoutes(app, { base, resolveScope, can })`.
  - Project routes register as today.
  - Workspace routes register under `/api/workspaces/:id/notes`, plus `/graph`, `/backlinks/:noteId` and `/tags`.
  - Workspace routes use the `allowed()` pattern from `knowledge-routes.ts:54`: `workspace.view` to read, `project.write` to change.
  - Note assets go under `WORKSPACE_ROOT/.knowledge/notes-assets/<ws>/`.
- **Collab.**
  - `/api/internal/collab/authorize` (`index.ts:3265`): left-join `projects` and take the workspace from `coalesce(notes.workspace_id, projects.workspace_id)`.
  - `/collab/saved`: `projectId` becomes optional. A workspace note announces a `workspace.note.changed` event so open tabs refresh.
- **Links and tags.** `apps/server/src/collab/note-documents.ts:26` `store()` and the REST PATCH both call a new `extractLinks(doc)` in `apps/server/src/note-links.ts`. It reads the `wikiLink` and `pageLink` nodes and the `#tag` text, and rewrites `note_links` and `note_tags` in the same transaction.
  - When a page is renamed, unresolved links whose `target_title` matches it get resolved.
- **Mirror.** Workspace notes are not mirrored to disk. Agents reach them through the tools in §5.

## 3. Web: the Notes area in the Knowledge section

- **Scope-aware API.** `lib/notes-api.ts` becomes `notesApi(scope)`, with `scope = {kind:"project",hash} | {kind:"workspace",workspaceId}`. `NotesContextValue.hash` becomes `scope` (`components/notes/notes-context.tsx`). `note-editor-impl.tsx:99` polls sync-status only for project scope. All existing notes components are reused unchanged otherwise.
- **Routes**, each with a `loading.tsx` per `apps/web/CLAUDE.md`:
  - `/{ws}/knowledge` gets top-level tabs, **Notes** (default) and **Knowledge bases** (today's `KnowledgeIndex`).
  - `/{ws}/knowledge/notes/[noteId]`: the editor, a backlinks panel ("Linked mentions" plus "Unlinked mentions" found by search), and a local-graph toggle.
  - `/{ws}/knowledge/graph`: the whole workspace graph.
  - `/{ws}/knowledge/search`: full search.
- **Sidebar.** `components/knowledge/knowledge-panel.tsx` shows the notes tree (reusing `note-tree-sidebar.tsx`) above the bases list. Update the section description in `lib/sections.ts`.
- **Editor additions**, which project notes get as well:
  - `components/notes/extensions/wiki-link.tsx`: an inline node. Typing `[[` opens title autocomplete, reusing the SlashCommand suggestion plumbing. An unresolved link shows dashed and creates the page on click.
  - Markdown round-trips as `[[Title]]`, through `note-markdown.ts` and the `@tiptap/markdown` serializer.
  - `#tag` is highlighted with a decoration plugin.
- **Graph.** Generalise `components/knowledge/knowledge-graph-view.tsx` to take generic `{nodes, edges}`.
  - Nodes: notes, plus optional tag nodes. Edges: wiki and page links, plus an optional parent edge.
  - Controls: search filter, show tags, show orphans, depth for the local graph, and colour groups by top-level folder (theme tokens only).
  - Clicking a node opens the note.
  - Measure the force layout. If it is O(n²) and slow above roughly 500 nodes, add a Barnes-Hut approximation.
- **Search** (Obsidian-like):
  - The query parser goes in `packages/protocol/src/note-query.ts`: words, `"phrases"`, `-exclude`, `tag:#x`, `path:Folder`, `title:`.
  - Results show highlighted snippets grouped by note.
  - **Cmd/Ctrl-O** opens a quick switcher that fuzzy-matches titles on the client over the tree. The existing `note-search-dialog.tsx` Cmd-P stays for full text.
- **Description field.** It is editable in `note-settings-dialog.tsx` and saved as `summary_source = "user"`, which is never overwritten. The Resources panel gets the same field for files.
- New UI uses theme tokens only, so `ui-color-lint.test.ts` passes.

## 4. Resource index and descriptions

- **Indexer.** `apps/server/src/resource-index.ts` runs a background `ResourceIndexer`.
  - The upload, move, delete and folder routes in `resource-routes.ts` enqueue work.
  - A reconcile pass uses `backend.walk` to catch S3 changes made elsewhere. It runs on boot and every 15 minutes, and diffs on etag or mtime.
  - Text comes from `extractDocument()` (`extract.ts:94`) and is cached on disk at `WORKSPACE_ROOT/.resources-index/<ws>/<sha>.txt`, keeping pdftotext's form-feed page breaks.
  - Files over a size cap, and binaries that cannot be extracted, are marked `skipped`: they get metadata only.
- **Descriptions.** `apps/server/src/knowledge-summaries.ts` keeps one queue for notes and resources.
  - It waits 30 seconds after the last edit and skips work when the text hash is unchanged.
  - It calls the workspace's cheap or search model through the existing `complete` routing, the same way `knowledge-graph.ts` `GRAPH_PROMPT` does. It asks for one line of at most 100 characters.
  - With no model configured, it falls back to the first sentence, as `heuristicGraph` does. It never overwrites a description a person wrote.

## 5. Agent access

### Tools

New file `packages/agent/src/tools/knowledge.ts`. Every tool delegates to a new `ctx.knowledge(name, args, ctx)` callback, built on the `ctx.coordination` pattern (`tool.ts:22`). The server resolves the workspace from `threadId`, so the agent never passes a workspace id.

Every item is addressed by one ref:
- `wnote:<id>`: a workspace note
- `pnote:<id>`: a project note
- `res:<storeId>/<key>`: a Resources file
- `kb:<baseId>/<docId>`: a knowledge-base document

| Tool | Permission | Purpose |
|---|---|---|
| `knowledge_list(scope, prefix, limit)` | read | Expand a folder of the catalog: notes subtree, resource folder, or knowledge-base documents. Returns refs, descriptions, sizes. |
| `knowledge_search(query, scope, limit)` | read | One ranked search across workspace notes, project notes (tsvector), resources (tsvector) and knowledge bases (existing BM25 `rankChunks`). Merged by normalised score. Returns ref, title, about 240-character snippet and location, never whole documents. |
| `knowledge_read(ref, offset, max_chars, pages, info_only)` | read | Notes as markdown, with outgoing links and backlinks. Resources and knowledge-base documents as cached extracted text, paged (default 8k characters; `pages:"3-5"` for PDFs). `info_only` returns metadata, description, heading outline and etag only. |
| `note_write(op, ref, parent, title, markdown, old_string, new_string, if_updated_at)` | write | `create`, `append`, `replace` and `edit` (unique find/replace on the markdown, like `edit_file`) on workspace or project notes. Goes through `markdownToNote` and `collab.writeNote` so open editors update live. Returns 409 on a stale `if_updated_at`. |
| `resource_write(op, ref, content, old_string, new_string, dest, if_match)` | write | `write` (create or overwrite a text file), `edit` (find/replace; text files directly, and `.docx`/`.pptx`/`.xlsx` server-side through the existing doc-kit `doc_edit` runner in `packages/agent/src/documents.ts` on a temp copy, then written back), `mkdir`, `move`, and `pull` (copy into the project, reusing the `/file/from-resource` logic in `index.ts:~4751`). `if_match` uses the etag to prevent lost updates. No delete. PDFs are read-only. |

- **Schemas.** Use `z.strictObject`, with `.nullable()` instead of `.optional()` (`schema.ts:209`).
- **Registry.** Append the tools at the **end** of `ALL` in `registry.ts:37`, which keeps the cache key order.
  - A new gate, `RegistryOptions.knowledge`, is on whenever the workspace has any notes, resources or bases.
  - The read tools go in every preset, including `readonly`, so Reviewer and Council can look things up.
  - The write tools go in `standard`, `ptc`, `minimal` and `documentation`. Read-only sessions are denied them by the existing `READ_ONLY_DENIAL`.
- **Server callback.** `apps/server/src/agent-knowledge.ts` has `AgentKnowledge.call()`.
  - It resolves the source thread to its project and workspace, and to the session owner's principal, the way `AgentMessaging.source()` does (`agent-messaging.ts:41`).
  - It checks `workspace.view` or `project.write` and dispatches to the notes service, `ResourceStoreService.backend()` plus `ResourceIndexer`, and `KnowledgeService`.
  - It is wired in `agent.ts` at three points: the native executor (around L2161), the OMP host tools (around L3289), and the MCP bridge. For the bridge, add `packages/omp-bridge/src/tools/knowledge.ts` (with `.optional()` there) and a new `"knowledge"` lease type in `bridge-leases.ts:187`, so Claude Code and Codex get the same tools.

### Catalog in the prompt

A `<workspace_knowledge>` block, rendered by `apps/server/src/knowledge-catalog.ts`.

- **Content.** One line per item: `ref · path/title · description`.
  - Workspace notes are shown as breadcrumb paths (for example `Company/Finance/2026 targets`).
  - Resources show path, type and size.
  - Knowledge bases show name, description and document count.
  - Project notes are left out, because `.agent/notes/` is already listed by `readKnowledge`. A single line points to `knowledge_search scope=project_notes`.
- **Budget.** At most about 6 KB (roughly 1.5k tokens).
  - Past that, deeper folders fold into `Finance/ (34 notes) → knowledge_list`.
  - Top-level items and recently edited items are kept first.
  - Ordering is deterministic and the block holds no timestamps, so it is byte-stable for the prompt cache.
- **Placement.**
  - **Native**: a new input to `buildPrompt` (`packages/agent/src/prompt.ts:93`). It is added as its own cacheable segment after project context and before the uncached file tree.
  - **CLI**: added to `assembleCliInstructions` (`cli-instructions.ts:144`) inside the per-session fixed prefix.
- **Stable within a session.** The catalog is frozen when the session starts. Later changes go on the next user message as a small `<workspace_knowledge_update>` line diff. This reuses the `knowledgeUpdate` diff in `cli-instructions.ts:267` for both native and CLI. The system prompt never changes mid-session, so cache hits survive edits.
- **Guide.** A short `KNOWLEDGE_TOOLS_GUIDE`, under 1,500 bytes, goes in `packages/protocol/src/model-routing.ts`. It says: "the catalog lists what exists; call `knowledge_search`/`knowledge_read` only when the task needs it; prefer `info_only` or `pages` before reading whole files."
- **Budget test.** Update `agent-context-budget.json` with `UCCH_UPDATE_CONTEXT_BUDGET=1` and check the new figures are what we expect.
- **Sub-agents.** Children run the same `#turn`, so they get the catalog and the tools automatically. Make sure `subagents.ts` and `startManaged()` do not strip the knowledge gate. Read-only managed agents get the read tools only.

## Build order

1. Migration, schema, scoped notes service and routes, and collab changes.
2. Scope-aware notes UI and the Knowledge > Notes area.
3. Wiki-links, tags, `note_links`, backlinks, graph, search parser and quick switcher.
4. Resource indexer and description queue.
5. Agent tools, server callback, bridge and host tools, catalog with freeze and diff, guide, budget.
6. Tests and docs (`docs/` page for workspace knowledge). Commit on a new branch.

## Verification

- **Unit tests (Vitest)**, run per file as noted in memory (not `pnpm test -- X`):
  - `note-links.test.ts`: extraction, plus unresolved links resolving on rename.
  - `note-query.test.ts`: the search parser.
  - Notes service: workspace scope, and the check constraint.
  - `notes-routes` workspace tests, modelled on `resource-routes.test.ts`: viewer gets 403 on write, a non-member gets 404.
  - `resource-index.test.ts`: on a `LocalBackend` temp dir, covering reindex on etag change and `skipped` binaries.
  - `knowledge-catalog.test.ts`: deterministic output, folding at the byte cap, and the diff.
  - Tool tests for `knowledge_*`, `note_write` and `resource_write`: paging, `info_only`, 409/412 conflicts, read-only denial.
  - `registry` order and strict-schema boot check.
  - `agent-context-budget.test.ts` and `ui-color-lint.test.ts`.
- **E2E (Playwright).** `apps/web/e2e/workspace-notes.spec.ts`:
  - Create pages, link them with `[[`, see the backlink, open the graph and click a node, and search with `tag:`.
- **By hand.**
  - Run the app with `DEV_AUTH_BYPASS`, or with headless Chrome over CDP if the extension is down.
  - Upload a PDF to Resources, wait for its description, then start a chat and check that the `context.injected` events show the catalog.
  - Ask "what is our 2026 revenue target?" and confirm the agent calls `knowledge_search`, then `knowledge_read` on the right note, and that a question that doesn't need knowledge makes no tool calls.
  - Ask it to update a meeting note and a `.txt`/`.docx` in Resources, approve, and check the edits show up live.
  - Check the cache canary shows hits on the second turn after a note edit made mid-session.
