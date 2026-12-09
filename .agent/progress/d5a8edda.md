# Spec

Daily per-user AI usage snapshots ("usage history"), kept after sessions are deleted, shown in Settings → Usage (own) and Admin → Usage (any user / all), downloadable per user as JSON for AI reference.

Decisions:
- Stored in Postgres table `usage_days`: one row per (user, UTC day). Totals columns + `breakdown` jsonb (models, projects, sessions) + `meta` jsonb (user email/name, generatedAt, version). `complete` false while the day is still running.
- Attribution as usage-report.ts: coalesce(threads.credential_user_id, created_by_user_id, projects.user_id).
- Time spent = sum(ended_at - created_at) of ended turns.
- Job: hourly tick upserts today (partial) and yesterday (complete); boot catch-up fills missing/incomplete days of the last 30 that have turns. Idempotent upsert.
- One query reads a day's turns joined to thread/project/workspace/user; pure `buildUsageDays()` aggregates (unit-tested).
- Routes: GET /api/me/usage-history?days=N, GET /api/me/usage-history/export (JSON file), admin GET /api/usage-history?userId=&days=, GET /api/usage-history/export?userId=, POST /api/usage-history/snapshot (run now).
- UI: `UsageHistory` card (daily table, expandable day: models/projects/sessions, Download JSON) in my-usage.tsx and usage-dashboard.tsx (follows admin user picker; "All users" shows a User column).

Files: packages/db/src/schema.ts + migration 0081, packages/protocol (UsageDay types), apps/server/src/usage-history.ts (+test), apps/server/src/index.ts (routes, timer), apps/web/src/lib/usage-history.ts, apps/web/src/components/usage/usage-history.tsx, my-usage.tsx, usage-dashboard.tsx.

# Todo

- [x] Schema table + migration
- [x] Protocol types
- [x] Server: usage-history.ts (query, pure build, upsert, scheduler) + tests
- [x] Server: routes + timer wiring in index.ts
- [x] Web: api client + UsageHistory component, mounted in both usage pages
- [x] Typecheck, tests, lint
- [ ] Verify against dev DB and in the browser (desktop + phone)
