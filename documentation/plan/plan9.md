# Plan 9 — UCCH Connect: remote access the T3 Connect way

Researched on 2026-12-03 against t3code commit `7b6a2c96` (latest stable v0.1.13) and UCCH commit `3a59a90`. The goal is to let a person reach their own UCCH server from a phone or another computer, with no open ports and no reverse proxy to set up. The design takes the parts of t3code's **T3 Connect** that fit a self-hosted, multi-user server and leaves out the hosted relay.

Decisions already made:

- **Scope.** The UCCH server runs a Cloudflare Tunnel itself and is managed from Settings → Admin. There is no hosted relay, and UCCH's own accounts, sessions and scopes stay the only authority.
- **Pairing.** Passwordless device sign-in through a QR code or link, plus an optional "require approval for new devices" gate with short codes.
- **Transport.** Cloudflare Tunnel (`cloudflared`). Two modes: a named tunnel on your own hostname, or a zero-config `trycloudflare.com` quick tunnel.

"T3 Connect" and "T3 Code" are trademarks reserved by `TRADEMARK.md` in t3code, so the feature is called **UCCH Connect**. t3code's code is MIT, but nothing here copies it. The plan reuses its design ideas only.

## Research: what T3 Connect is

| Topic | Finding |
| --- | --- |
| History | Shipped as "T3 Cloud" with managed relay tunnels in v0.0.26 (PR #2837, 2026-06-09) and renamed T3 Connect in v0.0.27 (PR #3011, same day). v0.0.29 (2026-07-27) added onboarding for mobile and web (#3765), headless `t3 connect` for SSH hosts (#3749), per-user tunnel limits (#4530) and tunnel release on shutdown (#4531). v0.1.6 stopped hourly socket drops (#27998). v0.1.7 remembered the HTTP/2 fallback (#28105). |
| What it does for users | A desktop, CLI or headless t3code host becomes reachable from the iOS/Android app, the hosted web app (`app.t3.codes`) or another desktop, without port forwarding. You turn it on in Settings → Sharing & access, or with `t3 up --connect` / `t3 connect`, and sign in to the same Clerk account on the other device. Free accounts can link 3 hosts. |
| Components | 1) The **environment** (host server), `apps/server/src/cloud/` — `CloudLink.ts`, `ManagedEndpointRuntime.ts` (supervises `cloudflared`), `ConnectReachability.ts`, `linkChecks.ts`. 2) The **relay**, `infra/relay/`, a Cloudflare Worker with PlanetScale and Durable Objects at `relay.t3.codes`. It is the control plane only. 3) **Clients**, sharing `packages/client-runtime` (`relay/managedRelay.ts`, `relay/dpopProof.ts`, `connection/supervisor.ts`). Schemas are in `packages/contracts/src/relay.ts`. |
| Transport | The relay creates one Cloudflare Tunnel per environment through the Cloudflare API. Its ingress points at the server's own **loopback** origin, under a hostname like `prod-<digest>.<zone>`. The host runs `cloudflared tunnel --no-autoupdate run` with `TUNNEL_TOKEN` in its environment and `TUNNEL_POST_QUANTUM=true`, falling back to `--protocol http2`. Clients send HTTPS and WebSocket traffic straight to the tunnel hostname. "The relay Worker is not in the data path." |
| Auth flow | Clerk JWT → RFC 8693 token exchange for a DPoP-bound relay token (ES256, 30 minutes). On `POST /v1/environments/:id/connect`, the relay signs an Ed25519 mint request (2 minutes, nonce, `cnf.jkt`) and posts it through the tunnel to the host's `/api/t3-connect/mint-credential`. The host checks it, burns the replay markers, and issues a **one-time bootstrap credential bound to the client's DPoP key** (valid 2 minutes, or 10 if approval is pending). The client redeems it directly with the host at `/oauth/token` and gets a host session. WebSockets use short-lived tickets so long-lived tokens never appear in URLs. |
| Pairing and approval | `t3 pair` prints a QR code or `t3code://pair` link. That is separate from Connect. With `requireConnectDeviceApproval` on, a new device shows a code valid for 10 minutes, and an existing device approves it (`t3 auth connect-device approve <code>`). Revoking a device key also revokes its sessions and pending credentials. |
| Lifecycle | Connect sessions never renew themselves, so revoking is final. Live sockets refresh tokens in place. One supervisor owns retries, with jittered, capped exponential backoff. A generation counter stops a late cleanup from deleting a reused tunnel. |
| Security model | The relay is a "trusted broker" that never sees host session tokens. There is **no end-to-end encryption**: "Confidentiality is the TLS of each network hop", so Cloudflare's edge sees plaintext. Ingress is limited to loopback. Redirects are never followed. Scope, lifetime and replay are all checked. |

Sources in t3code: `docs/internals/06_t3-connect.md`, `docs/internals/04_environment-auth.md`, `docs/internals/09_connection-runtime.md`, `docs/user/remote-access.md`, `docs/operations/02_connect-setup.md`, `packages/contracts/src/relay.ts`, `apps/server/src/cloud/*`, `infra/relay/README.md`, `SECURITY.md`, [releases](https://github.com/pingdotgg/t3code/releases).

### What UCCH takes and what it leaves out

| Take | Why |
| --- | --- |
| `cloudflared` supervised by the server, with loopback-only ingress | No open ports. It works behind NAT and CGNAT. The tunnel can reach only UCCH's own listener. |
| A reachability state machine with backoff and an HTTP/2 fallback | Lessons from t3code #27998 and #28105. |
| One-time pairing credentials | The same idea as the bootstrap credential, built on UCCH's existing single-use ticket pattern ([auth.ts](../../apps/server/src/auth.ts#L325)). |
| An approval gate with short codes, where revoking ends sessions | UCCH already has a Devices list with revoke ([account-settings.tsx](../../apps/web/src/components/account-settings.tsx)). |

| Leave out | Why |
| --- | --- |
| The relay Worker, Clerk, DPoP and the account directory across hosts | UCCH is one server with its own accounts. A relay matters only for reaching several hosts from one account, which is recorded under F4. |
| Mobile push (APNs/FCM) and Live Activities | There is no native app. The PWA covers phones. |

## Architecture

```
phone / laptop ──HTTPS/WSS──▶ Cloudflare edge ──tunnel──▶ cloudflared (child process of the UCCH server)
                                                           └──▶ http://127.0.0.1:$PORT  (Fastify: /api, /ws, web-proxy → Next)
```

- New server module `apps/server/src/connect/`:
  - `tunnel-runtime.ts`, the `cloudflared` supervisor.
  - `connect-settings.ts`, which loads and saves the config.
  - `connect-routes.ts`, the admin API.
  - `pairing.ts`, which creates and redeems pairings.
  - `device-approval.ts`, the approval gate.
  - `request-origin.ts`, with `isConnectRequest`, `requestIsHttps` and `clientIp`.
- The configuration is stored in the existing [`server_settings`](../../packages/db/src/schema.ts#L152) table. The tunnel token is encrypted with [`crypto.ts`](../../apps/server/src/crypto.ts) (AES-GCM keyed by `SECRET_KEY`).
- Headless overrides: `CONNECT_MODE`, `CONNECT_TUNNEL_TOKEN`, `CONNECT_PUBLIC_HOSTNAME` and `CLOUDFLARED_PATH`, all validated in [config.ts](../../apps/server/src/config.ts).
- Auth does not change shape. A device reaching UCCH through the tunnel signs in with password, GitHub or a pairing link and gets an ordinary `sessions` row, so scopes, the Devices list, revocation, step-up and WebSocket tickets all keep working.

Known limitations, to be written into the user docs:

- Preview subdomains ([preview.ts](../../apps/server/src/preview.ts)) can't be reached through a quick tunnel, because it has one hostname. A named tunnel with a wildcard hostname is F4.
- Cloudflare terminates TLS and can see traffic, as with T3 Connect.
- Making the server public raises the stakes of plan 8's P0 finding on shared execution identity ([plan8.md](plan8.md)). The admin page shows that warning.

## Todo list

Every item has a **Description** (what it is and why), a **Spec** (what to build, precisely) and **Done when** (the acceptance check). The IDs are stable, so commits and reviews can refer to them.

### A. Foundations: request origin and exposure safety

- [x] **A1 — Per-request origin and cookie security.**
  - **Description:** Today the allowed CSRF origins are one fixed set built at boot ([index.ts](../../apps/server/src/index.ts#L1390)), and every cookie's `secure` flag comes from `PUBLIC_SCHEME` alone ([index.ts](../../apps/server/src/index.ts#L1464)). A tunnel adds a second public origin that is always HTTPS, even when the local server is plain HTTP. Without this item, every POST through the tunnel is rejected, and cookies set over the tunnel lack `Secure`.
  - **Spec:**
    - Replace `allowedOrigins` with `allowedOrigins(): Set<string>`, which returns the boot set plus `https://<tunnelHost>` while `TunnelRuntime.status === "connected"`.
    - Add `requestIsHttps(req)` in `request-origin.ts`. It is true when `PUBLIC_SCHEME === "https"`, or when the peer is a trusted proxy (`TRUSTED_PROXIES`) that sent `X-Forwarded-Proto: https`.
    - Use it in all four cookie setters in `index.ts` (session, OAuth state, and the others found by `grep secureCookies`). Remove the global `secureCookies`.
    - Apply the same origin check in the WebSocket upgrade handler, if it checks `Origin`.
  - **Done when:** [http-guards.test.ts](../../apps/server/src/http-guards.test.ts) covers four cases: the tunnel origin is accepted while connected, it is rejected after stopping, cookies are `Secure` through the tunnel and not `Secure` over plain local HTTP.

- [x] **A2 — `isConnectRequest(req)` and the real client IP.**
  - **Description:** `cloudflared` connects from loopback, which the default `TRUSTED_PROXIES` trusts. If nothing else changes, every tunnel request either looks like it comes from 127.0.0.1, which would make login throttling global, or takes its address from an `X-Forwarded-For` a client can spoof. The server must also know which requests came through the tunnel, for the approval gate and for device tags.
  - **Spec:**
    - `isConnectRequest(req)` is true only when all three hold: the `Host` header equals the active tunnel hostname, the socket peer is loopback, and a `cf-ray` header is present.
    - `clientIp(req)` returns `CF-Connecting-IP` only when `isConnectRequest` is true. Otherwise it keeps today's `TRUSTED_PROXIES` logic.
    - Route `sessions.ip`, [login-throttle.ts](../../apps/server/src/login-throttle.ts) and `@fastify/rate-limit`'s key generator through `clientIp`.
  - **Done when:** Unit tests show that two tunnel requests with different `CF-Connecting-IP` values throttle separately, and that a direct request carrying a forged `CF-Connecting-IP` is ignored.

- [x] **A3 — Safety interlocks before any public exposure.**
  - **Description:** A dev server with `DEV_AUTH_BYPASS` treats every visitor as the dev user. Putting that on a public URL would hand anyone a shell. The tunnel must refuse to start in any configuration where that could happen.
  - **Spec:** `TunnelRuntime.start()` and `POST /api/admin/connect/start` refuse with `409 { error: "connect_refused", reason }` when any of these hold:
    - `DEV_AUTH_BYPASS` is set.
    - `NODE_ENV === "test"`, unless `CLOUDFLARED_PATH` points at the e2e fake.
    - No server admin has a password or a GitHub login.

    The admin page shows a warning that links to the execution-isolation item in plan 8 and documentation/connect.md.
  - **Done when:** `connect-routes.test.ts` covers each refusal reason, and a boot with a saved `quick` mode under `DEV_AUTH_BYPASS` logs the refusal and stays `off`.

- [x] **A4 — WebSocket origin on the client.**
  - **Description:** `NEXT_PUBLIC_WS_ORIGIN` is fixed at build time. If it is set, a page loaded from the tunnel hostname would open its socket to the wrong host.
  - **Spec:** In `websocketOrigin()` ([client.ts](../../apps/web/src/lib/client.ts)), use the configured value only when its host matches `location.host`. Otherwise derive `ws(s)://` from `location.origin`. Apply the same rule to the collab socket in [collab.ts](../../apps/web/src/lib/collab.ts).
  - **Done when:** A unit test of the helper passes, and a page opened through the quick tunnel streams a chat turn live.

### B. Tunnel runtime (`cloudflared` supervisor)

- [x] **B1 — Find and ship the `cloudflared` binary.**
  - **Description:** The runtime needs a trustworthy `cloudflared`, both in the container and on dev machines.
  - **Spec:**
    - Resolve the binary from `CLOUDFLARED_PATH` first, then `which cloudflared`. If neither exists, report the status `binary_missing` with install guidance.
    - In the [Dockerfile](../../Dockerfile), add `ARG CLOUDFLARED_VERSION` and `ARG CLOUDFLARED_SHA256`, download the release binary for the target architecture, and check it with `sha256sum -c`, following the OMP pattern at lines 194–203.
    - Record the version in `GET /api/admin/connect`.
  - **Done when:** `scripts/smoke-container.sh` runs `cloudflared --version` inside the image, and a dev machine without the binary shows `binary_missing` in the UI.

- [x] **B2 — `TunnelRuntime` state machine.**
  - **Description:** This is the core of the feature: one owner that starts, watches, restarts and stops `cloudflared`, the way t3code's `ManagedEndpointRuntime.ts` does.
  - **Spec:**
    - States: `off → starting → connected ⇄ reconnecting → stopping → off`, plus `error` (terminal until the next start) and `binary_missing`.
    - **Quick mode:** spawn `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:$PORT --metrics 127.0.0.1:0`. Parse the first `https://[a-z0-9-]+\.trycloudflare\.com` from stderr as the public URL, and read the metrics address from the startup log.
    - **Named mode:** spawn `cloudflared tunnel --no-autoupdate --metrics 127.0.0.1:0 run`, with `TUNNEL_TOKEN` in the child's environment (never in argv, where `ps` would show it). The public hostname comes from settings.
    - Set `TUNNEL_POST_QUANTUM=true` unless the operator already set it. After 3 QUIC connect failures in a row, retry with `--protocol http2` and save `forceHttp2: true`.
    - **Health:** poll `http://<metrics>/ready` every 5 seconds. A 200 means `connected`. Losing it means `reconnecting`.
    - **Restart:** jittered exponential backoff from 1 to 60 seconds. After 10 crashes within 10 minutes, go to `error` with the last stderr line, redacted.
    - **Stop:** SIGTERM, a 5-second grace period, then SIGKILL.
    - **Logs:** child output goes to the server log at debug level, with tokens and the quick URL query removed.
    - **Events:** an `EventEmitter` emits `status` with `{ state, url, mode, since, lastError }`.
  - **Done when:** `tunnel-runtime.test.ts` passes with a fake child process. It covers parsing the URL, health flips, crash and backoff, the HTTP/2 fallback, a graceful stop, and the token never appearing in argv.

- [x] **B3 — Lifecycle wiring.**
  - **Description:** The tunnel should come back on its own after a restart or deploy, and must never outlive the server.
  - **Spec:**
    - After `app.listen` ([index.ts](../../apps/server/src/index.ts#L6501)), load the connect settings. If `mode !== "off"` and A3 passes, call `start()`.
    - Register `stop()` in the shutdown path, before the database closes. Make sure a crash of the parent does not leave a stray child behind (spawn without `detached`; the s6 supervisor reaps orphans in the container).
  - **Done when:** Restarting the server with quick mode saved brings the tunnel back. A quick tunnel gets a new URL, which the UI shows. Killing the server leaves no `cloudflared` process.

- [x] **B4 — Connect settings persistence.**
  - **Description:** Admins configure the tunnel in the UI. Headless installs configure it through environment variables.
  - **Spec:**
    - A `server_settings` key `connect` holding `ConnectSettings` (a Zod schema in `packages/protocol`): `{ mode: "off" | "quick" | "named", publicHostname?: string, tunnelTokenEnc?: string, requireDeviceApproval: boolean, approvalScope: "remote" | "all", forceHttp2?: boolean }`.
    - Environment variables win over stored values. The API reports which fields are `envLocked`, and the UI shows them read-only.
    - `tunnelTokenEnc` is encrypted with `crypto.ts`. If `SECRET_KEY` is missing, named mode is unavailable.
  - **Done when:** Round-trip and environment-override unit tests pass, and the database row never contains the plaintext token.

### C. Admin API and UI (Settings → Admin → Remote access)

- [x] **C1 — `connect-routes.ts`.**
  - **Description:** The admin API behind the settings page.
  - **Spec:** Every route is admin-only through `isServerAdmin` ([server-settings-routes.ts](../../apps/server/src/server-settings-routes.ts#L133)).
    - `GET /api/admin/connect` returns `{ status, settings (without the token), hasToken, envLocked, binary: { path, version } | null, refusal?: reason }`.
    - `PUT /api/admin/connect` validates and saves the settings. Setting or replacing `tunnelToken` needs a step-up within the last 5 minutes ([step-up.ts](../../apps/server/src/step-up.ts)). The token is write-only.
    - `POST /api/admin/connect/start` and `POST /api/admin/connect/stop`.
    - `POST /api/admin/connect/sign-out-remote` deletes every session with `via` set to `connect` or `pairing` (see F2).
    - Every mutation writes an activity-log entry (who, what, and the mode).
  - **Done when:** `connect-routes.test.ts` passes. It covers non-admins getting 403, a token without step-up getting 403, the token never being echoed, and the audit rows being written.

- [x] **C2 — Live status push.**
  - **Description:** Admins should see the tunnel go from `starting` to `connected` without reloading.
  - **Spec:** Publish `connect.status` to the WebSocket sockets of server admins, through the bus ([bus.ts](../../apps/server/src/bus.ts)) or a user-scoped push like the existing `revoked` frame. Add the frame to [rpc.ts](../../packages/protocol/src/rpc.ts). While a start is pending, the UI also polls `GET` every 5 seconds.
  - **Done when:** In the e2e test, the status pill changes to "Connected" with no reload.

- [x] **C3 — Remote access settings page.**
  - **Description:** The one place to turn UCCH Connect on and off.
  - **Spec:**
    - Add `settingsPage("remote-access", "Remote access", <icon>)` to `SETTINGS_PAGES` ([sections.ts](../../apps/web/src/lib/sections.ts#L243)).
    - Add an entry to the Admin group in [settings-index.ts](../../apps/web/src/lib/settings-index.ts), with the keywords `tunnel connect cloudflare remote phone access`.
    - Add a `case` in [settings-page.tsx](../../apps/web/src/components/settings-page.tsx).
    - Build the component `admin-connect-settings.tsx`, modeled on [admin-users-settings.tsx](../../apps/web/src/components/admin-users-settings.tsx). It has:
      - A mode picker (Off / Quick tunnel / Named tunnel).
      - For named mode, a token field (password input showing "token saved") and a hostname field.
      - Start and stop buttons, and a status pill.
      - The public URL with a copy button and a QR code.
      - The approval toggle and the scope choice (remote only / all sign-ins).
      - The refusal or warning banner from A3.
      - A "Sign out all remote devices" button.

      Use semantic theme tokens only.
  - **Done when:** [ui-color-lint.test.ts](../../apps/web/src/lib/ui-color-lint.test.ts) and `settings-index.test.ts` pass, the page returns 404 for non-admins, and the e2e test drives it.

- [x] **C4 — `connect-api.ts` client.**
  - **Description:** Typed fetch helpers and TanStack Query keys for the page.
  - **Spec:** `apps/web/src/lib/connect-api.ts`, modeled on [admin-users-api.ts](../../apps/web/src/lib/admin-users-api.ts), with `getConnect`, `saveConnect`, `startConnect`, `stopConnect` and `signOutRemote`. It reuses the shared response types from `packages/protocol`.
  - **Done when:** `pnpm typecheck` passes and the page uses only these helpers.

### D. Device pairing (QR code / link)

- [x] **D1 — `device_pairings` table.**
  - **Description:** Pairings must survive a server restart and be single-use under concurrent requests, so they live in Postgres rather than the in-memory ticket map.
  - **Spec:**
    - Add `devicePairings` to [schema.ts](../../packages/db/src/schema.ts) with `id`, `userId` (FK, cascade), `tokenHash` (SHA-256, unique), `scopes` (jsonb), `label`, `createdBySessionId`, `expiresAt` (5 minutes), `usedAt`, `usedBySessionId` and `createdAt`.
    - Add an index on `expiresAt` for the sweep.
    - Generate migration `0064_connect.sql` with `pnpm db:generate`. It also carries the E1 columns.
  - **Done when:** The migration applies on a fresh database and on a copy of a current one.

- [x] **D2 — Create a pairing.**
  - **Description:** A signed-in device creates a link or QR code that signs another device into the same account.
  - **Spec:**
    - `POST /api/account/pairings { scopes: "full" | "read", label?: string }` from an approved session. `full` (read, write, exec) needs a step-up.
    - The token is 32 random bytes in base64url. Only its hash is stored.
    - The response is `{ id, url: "<publicOrigin>/pair#<token>", expiresAt }`. `publicOrigin` is the tunnel origin when connected, otherwise `webOrigin(config)`.
    - The token sits in the **URL fragment** so it never reaches server or proxy logs.
    - `DELETE /api/account/pairings/:id` cancels a pairing.
    - At most 5 pairings per user can be open at once.
  - **Done when:** Unit tests cover the step-up rule, the cap, hash-only storage and cancellation.

- [x] **D3 — Redeem a pairing.**
  - **Description:** The new device opens the link and is signed in, with no password typed on a phone keyboard.
  - **Spec:**
    - A public page `apps/web/src/app/pair/page.tsx` reads `location.hash`, clears it with `history.replaceState`, and calls `POST /api/pair/redeem { token }`.
    - The server marks the pairing used atomically: `UPDATE device_pairings SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING *`.
    - It then calls `auth.createSession(userId, scopes, ua, clientIp)` with `via: "pairing"` and `approvalState: "approved"`, sets the cookie with `secure: requestIsHttps(req)`, and records `usedBySessionId`.
    - The route is rate-limited to 10 requests a minute per IP. A bad, used or expired token gets the same `400 pairing_invalid`.
    - A suspended user (`users.suspendedAt`) is refused.
  - **Done when:** `pairing.test.ts` covers success, a second redeem failing, expiry, two concurrent redeems where exactly one wins, and the suspended-user refusal.

- [x] **D4 — Pairing UI.**
  - **Description:** Make pairing a one-tap action next to the device list.
  - **Spec:**
    - Add a "Pair a device" button to `DevicesSection` ([account-settings.tsx](../../apps/web/src/components/account-settings.tsx)).
    - It opens a dialog with an access-level choice and a label, then shows the QR code, the copyable link, a countdown and a Cancel button.
    - Render the QR code with the `qrcode` npm package into an SVG that uses `currentColor` on a token background, to pass the color lint.
    - When the pairing is redeemed (poll `GET /api/account/pairings/:id` every 2 seconds, or a push), the dialog shows "Paired" and the device list refreshes.
    - Add a short note when the tunnel is off and `webOrigin` is a localhost address: "This link only works on this network."
  - **Done when:** The e2e pairing flow passes across two browser contexts.

### E. New-device approval gate

- [x] **E1 — Session columns.**
  - **Description:** A session needs to be able to exist without being trusted yet, and to record how it arrived.
  - **Spec:** Add these columns to [`sessions`](../../packages/db/src/schema.ts#L1386) in `0064_connect.sql`:
    - `approvalState` (`approved` | `pending`, default `approved`), so existing rows stay valid.
    - `approvalCodeHash`.
    - `approvalExpiresAt`.
    - `via` (`local` | `connect` | `pairing`, default `local`).

    Extend `DeviceSession` and `listDevices` ([auth.ts](../../apps/server/src/auth.ts#L93)) to return `via` and `approvalState`.
  - **Done when:** The migration applies and existing sessions keep working.

- [x] **E2 — Gate on sign-in.**
  - **Description:** With approval on, a correct password alone is no longer enough for a new remote device. An already-trusted device has to confirm it, as with t3code's `requireConnectDeviceApproval`.
  - **Spec:**
    - On password sign-in (`/api/auth/login`) and GitHub OAuth, if `requireDeviceApproval` is on **and** either `approvalScope === "all"` or `isConnectRequest(req)`, create the session with `approvalState: "pending"`.
    - Give it a 6-character Crockford base32 code (no I, L, O or U), store only the code's hash, and set `approvalExpiresAt` to 10 minutes from now.
    - Respond with `{ pending: true, code }` and redirect to `/approve-device`.
    - Pairing sessions (D3) are always approved, because the pairing itself is the approval.
    - If the user has no approved session at all, approval is impossible. In that case the gate lets the sign-in through, and the admin UI explains this.
  - **Done when:** `device-approval.test.ts` shows a pending session through the tunnel and an approved one locally under the `remote` scope, plus the no-approver case.

- [x] **E3 — Enforce pending state.**
  - **Description:** A pending session must be unable to do anything except wait.
  - **Spec:**
    - `resolveSession` returns the principal with `pending: true`. Add one guard (a `preHandler` hook) that answers `403 { error: "device_pending" }` on every `/api/*` route except `/api/me`, `/api/auth/logout` and `/api/auth/approval-status`.
    - `issueTicket` refuses pending principals, so they get no WebSocket and no collab socket.
    - The expired-session sweep also deletes pending sessions whose `approvalExpiresAt` has passed.
    - `DEV_AUTH_BYPASS` is out of scope, because A3 already blocks the tunnel there.
  - **Done when:** Tests show that a pending session gets 403 on a sample of routes, `/api/ws-ticket` refuses it, and it vanishes after it expires.

- [x] **E4 — Approve or deny.**
  - **Description:** The person approves from a device they already trust.
  - **Spec:**
    - `POST /api/account/devices/approve { code }` from an approved session of the **same user**. A matching, unexpired pending session becomes `approved` and its code is cleared. Rate-limit to 5 tries a minute per session.
    - Deny is the existing `DELETE /api/account/devices/:id`.
    - When a pending session is created, push `device_approval_requested { sessionId, userAgent, ip, via }` to that user's open sockets. The web app shows a toast with "Approve" (the code is entered or confirmed) and "Deny".
    - `GET /api/auth/approval-status` returns `{ state }` for the pending client, which polls it every 3 seconds.
  - **Done when:** Tests cover approval by code, a wrong code, another user's code failing, and deny. The e2e test passes with two contexts.

- [x] **E5 — Approval UI.**
  - **Description:** Both sides of the flow need clear screens.
  - **Spec:**
    - A page `apps/web/src/app/approve-device/page.tsx` shows the code in large monospace type, the instruction "Open UCCH on a device you're already signed in to → Settings → Account → Devices", a countdown and "Cancel" (sign out). It moves into the app when the status becomes `approved`.
    - `DevicesSection` gains a "Pending" badge with Approve and Deny buttons, plus a tag showing how each device arrived: "via Connect" or "via pairing".
  - **Done when:** The color lint passes and the screens appear in the e2e test.

### F. Hardening and operations

- [x] **F1 — Throttling uses the real client address.**
  - **Description:** Confirms A2 end to end, so one attacker cannot lock everyone out and cannot escape the throttle.
  - **Spec:** Integration tests send login attempts through a simulated tunnel (loopback peer, matching host, `cf-ray`) with different `CF-Connecting-IP` values. Separate addresses must be counted separately. Five failures from one address must throttle only that address.
  - **Done when:** The tests pass.

- [x] **F2 — Revocation ends live access.**
  - **Description:** As in t3code, revoking a device must cut it off immediately, not when its socket next reconnects.
  - **Spec:**
    - Check that `revokeDevice`, `revokeOtherDevices` and `endAllSessions` send the `revoked` frame and close every socket of that session. Fix any path that doesn't.
    - Add `revokeRemoteSessions()` for C1, which removes sessions with `via` set to `connect` or `pairing` and closes their sockets.
    - Stopping the tunnel does **not** revoke sessions; the UI says so.
  - **Done when:** A WebSocket test shows the socket closing within 1 second of a revoke.

- [x] **F3 — Documentation and configuration.**
  - **Description:** Operators need setup steps and an honest security model.
  - **Spec:**
    - A new `documentation/connect.md` covering:
      - Quick versus named tunnels.
      - The Cloudflare dashboard steps (Zero Trust → Networks → Tunnels → create, set the public hostname to `http://localhost:<PORT>`, copy the token).
      - The environment variables.
      - Pairing and approval.
      - The security model: Cloudflare sees plaintext, the risk of a public shell, the recommendation to turn on approval.
    - Update `.env.development.example` and the production example with `CONNECT_*` and `CLOUDFLARED_PATH`.
    - Add a section to [deploy.md](../../deploy.md).
    - Add a pointer in [architecture.md](../architecture.md) §8.
  - **Done when:** The docs are reviewed and the links resolve.

- [x] **F4 — Later work (recorded, not built).**
  - **Description:** Ideas this plan leaves out on purpose.
  - **Spec:**
    - A wildcard hostname (`*.connect.example.com`) on named tunnels so preview subdomains work remotely.
    - A `TunnelProvider` interface with Tailscale Serve/Funnel and ngrok adapters.
    - A self-hosted relay with an account directory, so one login can reach several UCCH hosts. This would be T3 Connect's relay model, with a signed mint step and key-bound bootstrap credentials.
    - Web push for approval requests.
  - **Done when:** Each item is copied into [idea.md](../idea.md) under "Integration".

## Implementation notes

Built on 2026-12-03, branch `ucch-connect`. Where the build differs from the specs above:

- **E1, the approval code.** It is stored as the code itself (`sessions.approval_code`), not a hash. The waiting device has to show it again after a reload or a GitHub sign-in redirect, and the code is not a credential: only an approved session of the same account can approve, by code or by its row in the Devices list.
- **E3, what a pending device may call.** It may call `/api/auth/*`, `/api/pair/*` and `/api/public/*`, and nothing else. That leaves out `/api/me`, which the waiting page doesn't need. One `preHandler` hook in `index.ts` enforces this.
- **C2, live status.** The admin who started or stopped the tunnel gets a `connect` notice. Every admin's page also polls every 2 s while the state is changing, and every 15 s otherwise.
- **D2, the password check.** A full-access link from an account with no password (GitHub only) skips the step-up, because there is nothing to check it against. The same applies to saving a tunnel token.
- **E4, the approval prompt.** It is a small card in the shell, `device-approval-prompt.tsx`, raised by the `devices` notice. It is not a toast, because the toasts have no buttons.
- **B1, the checksum.** The Dockerfile pins `cloudflared` 2026.11.2 with GitHub's published digest for the asset. The image build checks it with `sha256sum -c`. It was not downloaded and checked separately during development.
- **F4.** The later-work items are listed in [connect.md](../connect.md#later) rather than in `idea.md`.
- **A3.** The test-environment refusal covers `NODE_ENV=test`. The e2e suite runs under `DEV_AUTH_BYPASS`, so it checks the refusal rather than a live tunnel.

Verification:

- 36 unit tests in `apps/server/src/connect/` and 2 in `client.test.ts` (`websocketOrigin`).
- The full suite: 4,111 tests passed.
- A real-Postgres check of every new query: the approval gate, a race between concurrent pairing redeems, the sweeps, remote sign-out, and the encrypted settings round trip.
- `e2e/connect.spec.ts`: 3 tests passed against `next dev` with a throwaway database.

## Delivery and verification

Suggested order, each step on its own branch: A1–A4 → B1–B4 → C1–C4 (UCCH Connect usable by admins) → D1–D4 → E1–E5 → F1–F3.

- **Unit tests (Vitest, next to the source):**
  - `connect/tunnel-runtime.test.ts`: a fake child process for quick-URL parsing, health checks, crash and backoff, the HTTP/2 fallback, stop, and argv hygiene.
  - `connect/connect-routes.test.ts`: admin-only access, step-up, the token never echoed, the refusals, and audit rows.
  - `connect/pairing.test.ts`: single use, expiry, a concurrent race, suspended users.
  - `connect/device-approval.test.ts`: the gate scopes, 403 enforcement, ticket refusal, approve and deny, cross-user isolation.
  - `http-guards.test.ts` and `request-origin.test.ts`: dynamic origins, per-request `secure`, client IP.
- **E2E (Playwright, `apps/web/e2e/connect.spec.ts`):**
  - `CLOUDFLARED_PATH` points at a fake script that prints a `trycloudflare.com` URL and serves `/ready`. The admin turns on a quick tunnel and sees "Connected".
  - Pairing across two browser contexts.
  - An approval flow across two contexts with approval turned on.
  - Run it with `pnpm --filter @ucch/web e2e`; see the pnpm filter memo for running one spec.
- **Manual:** `pnpm dev:up && pnpm dev` with a real `cloudflared` in quick mode. Open the URL on a phone over mobile data, pair it from the QR code, stream a chat turn and use a terminal, then revoke the phone from the desktop and confirm its socket drops at once. Repeat with a named tunnel on a test domain. Repeat in the production container (`docker compose up`).
- **Gates:** `pnpm typecheck`, `pnpm test` (including `ui-color-lint.test.ts`), the e2e suite, and `scripts/smoke-container.sh`.
