# 7. Settings, API and administration

Previous: [Databases and servers](06-databases-and-servers.md) · [Guide contents](README.md) · Next: [Making a change](08-making-a-change.md)

## Three sets of settings

| Settings | Address | Belongs to |
|---|---|---|
| Account | `/setting/{page}` | the person |
| Workspace | `/{workspace}/workspace-settings/{page}` | the workspace |
| Admin | `/admin/{page}` | the whole server; administrators only |

All three lists are in [`sections.ts`](../../apps/web/src/lib/sections.ts). [`settings-index.ts`](../../apps/web/src/lib/settings-index.ts) groups them and holds the search words.

<img src="../images/phone-settings.png" alt="The Preferences page on a phone" width="300">

## Members and roles

![The Members and roles page of a workspace](../images/members.png)

| Role | Can |
|---|---|
| Owner | do everything. The owner cannot be removed. |
| Admin | do everything except delete the workspace or change the owner |
| Member | create projects and sessions, and work with agents |
| Viewer | read only |

Creating projects or sessions can also be allowed or blocked for one person. The interface and the server share these rules from `packages/protocol`, so a button is hidden exactly when the server would refuse. The server's check is the one that protects the data.

## Usage

Each person sees their own AI use by model and day. Administrators see the whole server under **Admin → Usage**.

![The Usage page with a chart of tokens for each day](../images/usage.png)

The numbers come from the `turns` table. `usage_days` keeps daily totals after sessions are deleted.

## API and webhooks

Another application can use UCCH through `/api/v1` with a personal key.

![The API access page with the API URL, two keys and an example request](../images/api-access.png)

```mermaid
flowchart LR
  app["Your application"] -->|"requests with a key"| v1["/api/v1"]
  v1 --> check{"May this key<br/>use this route?"}
  check -->|no| refused["403"]
  check -->|yes| main["The same commands<br/>and routes the app uses"]
  main --> events[("Events")]
  events -->|"live event stream"| app
  events -->|"signed webhook"| hook["Your webhook address"]
```

- A key has its owner's roles, and no more. It can be read only, or read and write.
- The server stores only a hash of the key. Suspending the account stops its keys.
- `apiKeyRefusal` in [`api-keys.ts`](../../apps/server/src/api-keys.ts) lists what a key can never do, such as change the account or read stored secrets. **If you add a route that a key must not reach, add it there.**
- Webhooks are signed and retried. They need `SECRET_KEY` on the server.

[`api.md`](../api.md) is the guide for people who use the API. The OpenAPI file is at `/api/v1/openapi.json`.

## Administration

![The admin Users page with four accounts](../images/admin-users.png)

Administrators add and suspend accounts, set storage limits, add [worker servers](06-databases-and-servers.md#worker-servers) and connect outside services. The server's domain is under **Admin → Integrations → Server address**; it is read-only when the server's environment sets it. For backups, see [backups and restore](../nodes.md#backups-and-restore).

## Secrets

Passwords, API tokens and SSH keys are encrypted with `SECRET_KEY` before they are stored ([`crypto.ts`](../../apps/server/src/crypto.ts)). If you lose `SECRET_KEY`, they cannot be read again. `log-redact.ts` removes secrets from logs, so extend it when you add a new kind of secret.

## Main files

| Area | Server | Web |
|---|---|---|
| Sign-in | [`auth.ts`](../../apps/server/src/auth.ts) | [`account-settings.tsx`](../../apps/web/src/components/account-settings.tsx) |
| Members | [`workspace-members-routes.ts`](../../apps/server/src/workspace-members-routes.ts), [`workspace-roles.ts`](../../packages/protocol/src/workspace-roles.ts) | [`workspace-members-settings.tsx`](../../apps/web/src/components/workspace-members-settings.tsx) |
| Usage | [`usage-report.ts`](../../apps/server/src/usage-report.ts), [`usage-history.ts`](../../apps/server/src/usage-history.ts) | [`components/usage`](../../apps/web/src/components/usage) |
| Public API | [`public-api`](../../apps/server/src/public-api), [`api-keys.ts`](../../apps/server/src/api-keys.ts) | [`api-access-settings.tsx`](../../apps/web/src/components/api-access-settings.tsx) |
| Webhooks | [`webhooks.ts`](../../apps/server/src/webhooks.ts) | [`webhook-settings.tsx`](../../apps/web/src/components/webhook-settings.tsx) |
| Server address, first setup | [`server-address.ts`](../../apps/server/src/server-address.ts), [`setup-routes.ts`](../../apps/server/src/setup-routes.ts) | [`server-address-settings.tsx`](../../apps/web/src/components/server-address-settings.tsx), [`setup-form.tsx`](../../apps/web/src/components/setup-form.tsx) |
| Admin users | [`admin-users-routes.ts`](../../apps/server/src/admin-users-routes.ts) | [`admin-users-settings.tsx`](../../apps/web/src/components/admin-users-settings.tsx) |

## Tests

```bash
pnpm exec vitest run apps/server/src/api-keys.test.ts apps/server/src/webhooks.test.ts apps/server/src/public-api
pnpm exec vitest run apps/server/src/workspace-members-routes.test.ts apps/server/src/usage-report.test.ts
```

## Limits

- A Resend key can be saved, but no feature uses it yet.
- On a project's **Manage** page, uptime and context use are placeholders.
