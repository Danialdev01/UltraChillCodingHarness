# Terminal agent parity with the session chat

Plan: terminal agent (apps/web/src/components/terminal/remote-chat-panel.tsx) gets the session chat's composer and message view, every harness (native, Claude Code, Codex, OMP, Antigravity) via `ssh_*` bridge tools, DB-persisted per-person history per server, attachments (images to model, other files over SFTP to ~/.ucch/uploads/<chatId>/), queue, effort, context meter.

- [x] 1–5 Backend core — done, 41 tests pass. RemoteCliTurnRunner type + approveTool/executorFor in remote-chat.ts; index.ts has `cli: undefined` TODO. smoke:server not yet run.
- [x] 8 Shared web components — chat-message.tsx (Message, all props optional but message), composer/{composer-shell (ComposerShell, ComposerTextarea, ComposerDivider, useAutoGrowTextarea), attach-menu, attachment-chips, mic-button, use-composer-attachments}. Web typecheck/lint/lint:ast/vitest pass. Not checked in a browser.
- [x] 6 SSH tools on omp-bridge — done (tools/ssh.ts, UCCH_BRIDGE_SSH, remoteTools hook, runRemoteSshTool)
- [x] 7 runRemoteCliTurn — done; OMP uses `remote` overlay preset (not --tools); Codex/Antigravity keep own tools locally. 300 tests pass, typecheck passed in worker.
- [x] 10 Docs: agent-reference.md "Terminal agent", spec.md §13 "Server agent"
- Final repo-wide checks blocked: pnpm commands failed with "Tool permission request failed: AbortError: Stream closed" (permission prompt unavailable).
- [x] 9 Panel rebuilt (remote-chat-panel.tsx, remote-chat-history.tsx, remote-chat-state.ts + test; use-voice-input accepts hash null). Typecheck/lint/9 tests pass. Not seen in a browser. Gaps: staged chip preview no-op, no account picker, chip tooltip wording.
- [ ] 10 Docs: agent-reference.md "Terminal agent", spec.md
- Steps 6–7 and 9 dispatched to two parallel workers.
- Done-gate also flagged tests/nodes/replication.test.ts and tests/nodes/resources.test.ts timeouts (likely load, not this change) — re-run at the end.
- [ ] Verify: vitest on touched files, typecheck, lint, lint:ast, smoke:server
