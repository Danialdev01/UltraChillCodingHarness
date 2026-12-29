# 8. Making a change

Previous: [Settings, API and administration](07-settings-api-admin.md) · [Guide contents](README.md)

Read [How it fits together](02-how-it-fits-together.md) first. It explains the terms used here.

## Where does the change belong?

```mermaid
flowchart TD
  start["What are you adding?"] --> q1{"Is it part of a project's<br/>or session's history?"}
  q1 -->|yes| command["A command and an event"]
  q1 -->|no| q2{"Does it change<br/>stored data?"}
  q2 -->|yes| route["A REST route<br/>and an activity log line"]
  q2 -->|no| q3{"Does it need<br/>server data?"}
  q3 -->|yes| get["A GET route<br/>and a query"]
  q3 -->|no| ui["Only the web app"]
```

## Add a REST route

1. Add it to the matching `*-routes.ts` file, or to `index.ts` if its neighbours are there.
2. Resolve who is asking, then check their role. Project routes answer 404, not 403, to people who are not members.
3. Check the body with a zod schema before using it.
4. For a write, add a line to [`route-audit.ts`](../../apps/server/src/route-audit.ts) for the activity log.
5. Decide whether an API key may call it. If not, add it to the lists that `apiKeyRefusal` uses in [`api-keys.ts`](../../apps/server/src/api-keys.ts).
6. Add a test that includes a person who must be refused.

`PUT /api/settings/session-branches` in [`index.ts`](../../apps/server/src/index.ts) is a short example to copy.

## Add a command and an event

`thread.update`, which renames, pins or archives a session, is a good example to follow. Search for it in each file.

| Step | File | What to add |
|---|---|---|
| 1 | [`commands.ts`](../../packages/protocol/src/commands.ts) | the command's shape |
| 2 | [`events.ts`](../../packages/protocol/src/events.ts) | the event's shape, such as `thread.updated` |
| 3 | [`rpc.ts`](../../packages/protocol/src/rpc.ts) | its entry in `REQUIRED_SCOPE`. A command without one is refused. |
| 4 | [`decide.ts`](../../apps/server/src/decide.ts) | the rule: command in, events or a refusal out |
| 5 | [`engine.ts`](../../apps/server/src/engine.ts) | how the event changes the tables, in `applyProjection` |
| 6 | [`decide.test.ts`](../../apps/server/src/decide.test.ts) | cases for success and for each refusal |
| 7 | [`realtime-cache.ts`](../../apps/web/src/lib/realtime-cache.ts) | which data the browser reloads |

If something slow must follow, add a reactor. Do not do it in `decide()` or inside the transaction.

Stored events are permanent. New fields must be optional, so that old events can still be read.

## Add a database column

1. Change [`schema.ts`](../../packages/db/src/schema.ts).
2. Run `pnpm db:generate`. It writes a numbered SQL file and a snapshot in `packages/db/migrations`.
3. Read the SQL. Make sure it is safe for a table that already has rows.
4. Restart the server, which applies it.
5. Test a full start on an empty scratch database:

```bash
SMOKE_DATABASE_URL=<empty scratch database> pnpm smoke:server
```

Never edit or renumber a migration that anyone has already run. Their database would no longer match the files, and the server would fail to start.

## Add a settings page

1. Add the page to its list in [`sections.ts`](../../apps/web/src/lib/sections.ts).
2. Add its group and search words in [`settings-index.ts`](../../apps/web/src/lib/settings-index.ts).
3. Draw it in the `switch` in [`settings-page.tsx`](../../apps/web/src/components/settings-page.tsx).

## Rules for the web app

[`apps/web/CLAUDE.md`](../../apps/web/CLAUDE.md) has the full list. The ones people miss most:

- Every route needs a `loading.tsx` with a skeleton shaped like the page.
- Layouts must not wait for data.
- Navigate with `TransitionLink` or `useTransitionRouter`, never `next/link`.
- After changing data, invalidate the queries that show it. Do not call `router.refresh()`.
- Load heavy editors only when they are needed.

`apps/web/src/app/navigation.test.ts` checks several of these.

## Test your change

```bash
# The tests you need, with a clean environment
env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 pnpm exec vitest run <files>

pnpm typecheck
pnpm lint
pnpm lint:ast     # this project's own conventions
```

| When you change… | Also run |
|---|---|
| dependencies, build scripts or migrations | `pnpm smoke:server`, as shown above |
| imports between packages | `pnpm deps:check` |
| something visible | the app itself, on a desktop and a phone width |

A package that the server imports must be listed in `apps/server/package.json`, even if Knip reports it as unused.

[`ci.yml`](../../.github/workflows/ci.yml) shows everything CI runs.

## Update the documents

| When you change… | Update |
|---|---|
| what a feature does | [`spec.md`](../spec.md) |
| a route, command, event or module | [`reference.md`](../reference.md) |
| a setting or how parts connect | [`architecture.md`](../architecture.md) |
| the public API | [`api.md`](../api.md) and `public-api/openapi.ts` |
| something this guide shows | the page here, and [its screenshot](README.md#updating-the-screenshots) |
