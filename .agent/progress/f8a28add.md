# Spec
- `.md` files in the file editor open in Tiptap (reuse TaskPlanEditor) by default; a pen icon in the path bar toggles raw (vim editor). Edits in Tiptap save via `save(path, markdown)` debounced.
- Office files (doc/docx/odt/rtf, xls/xlsx/ods, ppt/pptx/odp, pdf) open in Collabora Online via WOPI when configured; otherwise the old behaviour.
- Config: `COLLABORA_URL` env (fallback) or Admin → Integrations `collaboraUrl`. `WOPI_HOST_ORIGIN` env overrides the WOPISrc origin (default webOrigin). Collabora aliasgroup only allows *.danialirfan.dev.
- Server: apps/server/src/wopi.ts (token HMAC, discovery cache, routes `/api/wopi/files/:id`, `/api/projects/:hash/collabora`).
- Web: lib/collabora.ts, components/office/collabora-frame.tsx, code-editor.tsx wiring, integration-settings field.

# Todo
- [x] protocol: collaboraUrl in integrations + collaboraEnabled view
- [x] server wopi.ts + config + index wiring
- [x] web collabora frame + code-editor wiring
- [x] markdown tiptap view + pen toggle
- [x] admin settings field
- [x] .env COLLABORA_URL, typecheck, tests, lint

# Spec
Document current subscription UI, backend, chat and OMP for video app reuse in documentation/ref/ai-integration.md.
# Todo
- [x] Trace account and chat paths
- [x] Write reference and update index
- [x] Verify references and diff
