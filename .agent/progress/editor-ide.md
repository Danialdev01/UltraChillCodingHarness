# Editor speed + IDE features (plan approved 2026-12-23)

Phase 1 (speed) DONE; stopped for review before Phase 2 (highlighting + keymap).

- [x] Timing marks: `apps/web/src/lib/editor-timing.ts` (+ test), wired in files-panel and vim-editor
- [x] Bench: `scripts/bench-editor.mjs run <origin> <session path> <email> <password>`
- [x] Keep-alive tabs (code-editor.tsx, KEPT_EDITORS 8)
- [x] Shared collab socket + spare ticket + primeCollab on tree mount (collab.ts, files-tree.tsx)
- [x] Build editor once (vim-editor binding compartment; LiveFile renders while read loads)
- [x] Hover warms collab doc; hover/click reads deduped (files-panel.tsx)
- [-] Server read cache: skipped (disk read ~1 ms)
- [x] Prod before/after: documentation/plan/editor-performance.md; raw JSON in .dev-data/bench/
- [x] Typing e2e check (/tmp script, not kept): edits reach disk once after open, switch, reopen

Bench setup (dev data only): project 11111111-… hash changed to `zztestusageh` (15-char hash 404'd), dev user added to workspace d6575049-…, project dir git-init'd, session d6vmbunzvkv9 created.

Phase 2 notes: an editor keybindings compartment already exists (`keybindings`, `lib/editor-keybindings`); check it before adding a new keymap setting.
