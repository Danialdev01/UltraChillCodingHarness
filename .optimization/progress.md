# Progress

## Phase 0, 31 December 2026

- Added the bench tools, `inventory.md`, and `apps/web/e2e/session-stage.spec.ts` (3 tests, pass on the original code).
- Existing `ws.test.ts` already covers replay order, no duplicates, resuming and unsubscribing midway. A slow client is not covered: add that test before changing replay.
- Bootstrap is defined inside `index.ts`, which starts a server on import, so `contract.mjs` records it from a running server for an owner, a member and a signed-out visitor.

Findings for later phases:
- After a click the address takes about 1.6 s to change even when everything is downloaded, though the chat is on screen sooner, and a cold chat makes 38 API calls. Splitting code alone will not fix that.
- 304 answers from bootstrap cost as many queries as full ones.
- `move.pg`, `chaos` and `delegation.pg` tests take 4 to 6 minutes each and set the length of a test run.
- A second build with its cache kept takes as long as a clean one. Find out why first in Phase 2.

## Phases 1 to 5, 31 December 2026

Finished. What was done, measured and rejected is in [final-report.md](final-report.md).
