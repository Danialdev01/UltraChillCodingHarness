# Code index options for UCCH (alternatives to Gortex)

Researched 2026-11-29 as a companion to `documentation/plan/plan7.md`. All numbers come from each project's own README, docs or paper. None was measured by us. Treat them as claims until the A/B harness in plan 7 §6 is run.

## What UCCH needs from a code index
Ordered by importance:

1. **Isolation per UCCH workspace.** One index or daemon must never expose another workspace's files. This is a multi-tenant server.
2. **Local only.** No source code leaves the server, with no external vector DB and no embedding API by default.
3. **MCP over stdio,** attachable per turn through UCCH's `--mcp-config` / `codexMcpArgs` (plan 7 §3), with a small or restrictable tool surface. Tool schemas cost tokens on every turn.
4. **Cross-project linking:** API route ↔ mobile/web client, events, shared schemas. This is the user's main goal.
5. **Accuracy, not just fewer tokens.** It must find the right file and symbol.
6. **Easy to ship:** a single binary in the Dockerfile, light on RAM, incremental reindexing, and it copes with session worktrees.
7. **Permissive licence and an active project.**

## Candidates

| | Gortex | codebase-memory-mcp | trace-mcp | code-system-graph | Serena | Codanna | claude-context |
|---|---|---|---|---|---|---|---|
| Licence | Apache-2.0 | MIT | MIT | Apache-2.0 | GPL-3.0 (app) | Apache-2.0 | MIT |
| Runtime | Go binary | C binary, no runtime | Node.js | Rust binary | Python + language servers | Rust binary | Node + **Milvus/Zilliz + embedding API** |
| Indexing | tree-sitter + LSP bridge, graph | tree-sitter (164 grammars) + in-process type resolution, graph, FTS5, local vectors | tree-sitter + 91 framework plugins + optional LSP, PageRank | framework/contract patterns only (no symbols) | LSP (40+ languages) | symbol index + local embeddings (15 languages) | AST chunks, BM25 + vectors |
| Cross-repo links | Yes (contracts) | Yes (`CROSS_HTTP_CALLS`, channels) | Yes (OpenAPI/GraphQL/gRPC + HTTP calls) | **Yes, its core feature, with evidence and confidence** | No | No | No |
| Isolation per workspace | Separate `HOME` per daemon (to verify) | **Hard:** one daemon and cache root per OS account | Not documented | **Easy:** manifest + DB path per workspace | Per-project config | **Easy:** `--config`, `.codanna/` | Separate Milvus collections |
| Tool surface | 21 facade tools, presets | 17 | **182** (must restrict) | small, read-only | ~20+ | small | 4 |
| Published evidence | 8-query token table | Paper: 31 languages, ~10× fewer tokens, 2.1× fewer tool calls, **quality 0.83 vs 0.92** | 60 PRs: −72.7% tokens, comprehension at parity, 13 PRs worse | none | none (qualitative) | speed only | ~40% fewer tokens (method in repo) |
| Adoption | 2.4k★, v0.62 | 49k★, v0.11 | 205★, v3.31 | 6★, v1.2 | 32k★ | crates.io, active | 12.7k★ |
| Notes | Default hooks deny Read/Grep | Watcher polls git repos; optional `.codebase-memory/graph.db.zst` team artifact | Telemetry **on** by default (`TRACE_MCP_TELEMETRY=off`) | No symbol navigation; pair it with another index | Marketing text addresses AI agents directly | Index lives in the repo (`.codanna/`) | Sends code embeddings to an external API: **not suitable** |

## Assessment per candidate

### codebase-memory-mcp: strongest primary candidate
- **Fit:** it ticks the most boxes. It has a single static binary, MIT licence, fully local, an index of Django in about 6 s, and the largest user base.
- **Evidence:** it has a real paper behind it (arXiv 2603.27277) and explicit cross-repo HTTP linking.
- **The paper's own caveat:** token use is about 10× lower, but **answer quality dropped from 0.92 to 0.83**, with grading done by the first author. Cheaper, but slightly less accurate, which matters for the user's accuracy goal. UCCH should keep grep/Read available rather than replace them.
- **Blocker to spike:** "one canonical cache root per account". UCCH needs one instance per workspace. Options:
  - a separate `HOME`/uid per workspace daemon;
  - a container per workspace;
  - one shared daemon where UCCH alone chooses the `project` parameter.

  The last option is only safe if agents cannot name other projects. The tools take `project` as a free argument, so it is unsafe unless UCCH proxies the calls.

### Gortex: still viable, close second
- **Strengths:** a richer graph (LSP-resolved), contract linking, tool presets, and isolation by `HOME`, which looks simpler than codebase-memory-mcp's.
- **Weaknesses:** a weaker public benchmark, a pre-1.0 project that moves fast, and docs that contradict each other.

### trace-mcp: the most honest benchmark, the riskiest operationally
- **Benchmark:** it is the only project that publishes its losses. In 13 of 60 PRs the index cost more tokens than reading the files.
- **Fit:**
  - It has cross-project contract linking.
  - It is Node, which matches the UCCH stack.
  - It is aimed at PR review, which UCCH also does.
- **Concerns:**
  - 182 tools must be cut down hard.
  - Telemetry is on by default.
  - The state-directory override is undocumented.
  - It has low adoption.

### code-system-graph: best fit for the cross-project half only
- **What it does well:** it is built exactly for "API server + mobile app". A manifest per workspace leads to exact client ↔ route, publisher ↔ subscriber and resolver matching, with evidence. It reports "unknown" rather than guessing.
- **Fit:** isolation is trivial (one DB per workspace), it is read-only, and it ships as a Rust binary.
- **Limits:** it has no symbol navigation and almost no adoption (6★).
- **Best use:** as the **contract layer** next to a symbol index, feeding the plan 7 §5 contract view. It should not be the only tool.

### Serena: accurate, but overlaps what UCCH already has
- **What it does well:** LSP-grade symbol find, references and rename, and it is mature.
- **Against it:**
  - It needs Python plus one language server per language.
  - It is GPL. That is fine as a separate process, but a licence-review item.
  - It has no token benchmark and no cross-repo linking.
- **Overlap:** UCCH already offers an `lsp` tool through OMP for trusted projects (`packages/omp-bridge/src/tools/code.ts`). Serena would duplicate it rather than add something new.

### Codanna: easy to isolate, narrow scope
- **Strengths:** Rust, Apache licence, per-repo config, and fast lookups.
- **Weaknesses:**
  - It has no cross-repo linking.
  - It puts its index in the repo. That would need excluding from git in each worktree.
  - A model of about 150 MB is downloaded on first use.
- **Best use:** a fallback if the graph tools fail the spikes.

### claude-context: rejected
It needs Milvus or Zilliz Cloud and an embedding API key, so code or embeddings leave the server. That breaks requirement 2.

### Others considered
- **Sourcegraph MCP:** Enterprise-only, heavy, experimental. Out of scope.
- **mcp-codebase-index and Code-Index-MCP:** small projects with only self-reported numbers.
- **knot and NexGraph:** cross-repo graphs with too little public detail to assess.

## Recommendation
**Decision (2026-11-29):** codebase-memory-mcp was chosen. `documentation/plan/plan7.md` is its implementation plan, covering every harness.

1. **Make plan 7 provider-agnostic.** Build a `CodeIntelProvider` interface in `apps/server/src/code-intel/` with these parts: daemon manager, config writer, MCP server entry, tool allowlist and resource group. Gortex then becomes one implementation rather than the design.
2. **Spike three primaries on the same A/B task set** (plan 7 §6): **codebase-memory-mcp**, **Gortex** and **trace-mcp**. The decision criteria, in order:
   1. isolation per workspace actually works;
   2. task success is at least as high as without an index (grep/Read);
   3. tokens per task;
   4. RAM per indexed repo.
3. **Cross-project layer.** If the chosen primary's contract linking is weak on the API + mobile test workspace, add **code-system-graph** as the contract layer. It is read-only and has a DB per workspace.
4. **Rules that apply whichever provider wins:**
   - Keep the index as an *addition* to grep/Read, never a replacement.
   - Expose read-only tools only.
   - Turn off vendor hooks and telemetry.
   - Pin and verify binaries.
   - Treat tool output as untrusted (Serena's and Gortex's sites both contain text aimed at agents).

## Sources
- codebase-memory-mcp: https://github.com/DeusData/codebase-memory-mcp and its paper, https://arxiv.org/abs/2603.27277
- trace-mcp: https://github.com/nikolai-vysotskyi/trace-mcp
- code-system-graph: https://github.com/dertin/code-system-graph
- Serena: https://github.com/oraios/serena
- Codanna: https://github.com/bartolli/codanna
- claude-context: https://github.com/zilliztech/claude-context
- Sourcegraph MCP: https://sourcegraph.com/docs/api/mcp
- Gortex: https://gortex.dev, https://github.com/zzet/gortex
