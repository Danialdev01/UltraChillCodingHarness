# Editor performance: open, switch, reopen

Phase 1 of the editor plan (speed first, then language support). Measured 2026-12-23.

## What is measured

`apps/web/src/lib/editor-timing.ts` times each file from the click to the next paint of:

- **visible**: the text is on screen (read-only while the shared copy is still on its way);
- **live**: it can be typed into.

There are three kinds: **open** (first time on the page), **switch** (to a tab already open) and **reopen** (closed, then opened again). `scripts/bench-editor.mjs run <origin> <session path> <email> <password>` drives headless Chromium through `playwright-core`. It opens `bench-1k.ts`, `bench-100k.ts` and `bench-900k.ts`, switches between them, then closes and reopens them, 10 rounds, and prints the medians. Files over about 2 MB are refused by the file API, so the large fixture is 900 KB.

Every number includes about 70 ms of Playwright's own click overhead (the time from `click()` to the event reaching the page). The real savings are therefore larger than the ratios show.

## Results: production build (`next build && next start`), ms, median

| Case | Before | After | |
|---|---:|---:|---:|
| open / live, 100 KB | 694 | 330 | 2.1× |
| open / live, 900 KB | 850 | 417 | 2.0× |
| reopen / live, 1 KB | 282 | 145 | 1.9× |
| reopen / live, 100 KB | 357 | 195 | 1.8× |
| reopen / live, 900 KB | 435 | 333 | 1.3× |
| switch / live, 1 KB | 253 | 66 | 3.9× |
| switch / live, 100 KB | 353 | 145 | 2.4× |
| switch / live, 900 KB | 435 | 176 | 2.5× |
| open / visible, 100 KB | 308 | 204 | 1.5× |
| reopen / visible, 1 KB | 97 | 83 | 1.2× |
| switch / visible, 900 KB | 160 | 176 | 0.9× |

Under `next dev` the same changes took switching from 540–750 ms to 160–270 ms. Dev mode isn't a fair yardstick: React's development build spends about 170 ms rendering before the file request even leaves.

## What changed

1. **Recent editors stay mounted** (`components/code-editor.tsx`, `KEPT_EDITORS = 8`). Each is hidden with CSS. Switching back is a style change: no read, no connection, no editor to build. Cursor, scroll and undo history survive.
2. **One editor per file** (`components/vim-editor.tsx`). The shared copy is bound into the existing editor through a `Compartment`, in the same transaction that brings its text in line with the document. Previously a read-only editor was built and then thrown away for a second, live one.
3. **The read and the shared copy start together** (`LiveFile`). The editor opens on whichever arrives first. Before, the live connection started only after the HTTP read had finished.
4. **One collaboration socket per browser tab** (`lib/collab.ts`, `HocuspocusProviderWebsocket`, `sessionAwareness: true`), replacing one socket per document. It is opened, and a spare sign-in ticket fetched, when the file tree first shows (`primeCollab`). The ticket request alone was about a third of the open time.
5. **Hover warms the document.** `prefetchFile` also opens the shared copy (`warmCollabDocument`), and the click takes it over. The hover's file read and the click's read share one request (`fetchQuery` under the read-ahead key).

## Not done, and why

- **Server read cache** (planned): reading a 1 MB file from disk takes about 1 ms, so a cache would save nothing measurable.
- **Switching to a large file** is about 100 ms of the browser re-laying out a hidden 900 KB editor. Shrinking that would mean keeping hidden editors laid out (`content-visibility`), at a memory cost.
- **5×** was reached in none of the cases. Switching came closest: 3.9× including Playwright's overhead, and far more without it (about 180 ms of real work down to near zero for 1 KB). Open and reopen are now dominated by building the editor and by React rendering the panel. Phase 2 (grammars loaded per language) shrinks the editor's chunk.
