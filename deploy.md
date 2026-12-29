# Deploy UCCH on Dokploy

UCCH runs as **one container** built from the [`Dockerfile`](Dockerfile): the app, the UI and its database, on port `3000`, with everything saved in `/data`.

Replace `ucch.example.com` with your domain throughout.

## What you need

- An **x86\_64 (amd64)** VPS with at least 2 vCPU / 4 GB RAM (8 GB recommended). ARM won't work.
- Dokploy installed on it: `curl -sSL https://dokploy.com/install.sh | sh`
- Ports **80** and **443** open.
- A DNS **A record** for `ucch.example.com` pointing at the VPS. On Cloudflare, set it to **DNS only** (grey cloud).

## 1. Create the application

1. In Dokploy: **Projects → Create Project** (e.g. `ucch`).
2. Open it: **Create Service → Application** (e.g. `ucch`).

## 2. Connect the code

In the application's **General** tab:

1. **Provider**: GitHub → this repository, branch **`main`**. Save.
2. **Build Type**: **Dockerfile**
   - Docker File: `Dockerfile`
   - Docker Context Path: `.`
   - Docker Build Stage: leave empty
3. Save.

## 3. Set the environment

In the **Environment** tab, paste [`.env.example`](.env.example) and save. A new server asks for its domain and first account when you open it (step 8).

To set them here instead, change:

```env
ROOT_DOMAIN=ucch.example.com
DEFAULT_USER_EMAIL=you@example.com
DEFAULT_USER_PASSWORD=choose-a-password
```

Leave `SECRET_KEY`, `POSTGRES_PASSWORD` and `DEV_DB_PASSWORD` empty; they're generated on first start. Save.

## 4. Add the domain

**Domains → Add Domain**:

- Host: `ucch.example.com`
- Container Port: **`3000`**
- HTTPS: **on**, Certificate: **Let's Encrypt**

## 5. Add the volume (required)

**Advanced → Volumes → Add Volume**:

- Type: **Volume Mount**
- Volume Name: **`ucch-data`**
- Mount Path: **`/data`**

Without it the container refuses to start (`/data is not a mounted volume`).

## 6. Set the update order (required)

**Advanced → Swarm Settings → Update Config**, paste this, and save:

```json
{
  "Parallelism": 1,
  "Order": "stop-first"
}
```

Without it, new deploys fail and the old version keeps running.

## 7. Deploy

Click **Deploy**. The first build takes about 10 minutes.

Then check it:

```bash
curl -s https://ucch.example.com/health
# {"status":"ok",...,"build":"2026…",...,"db":"ok","web":"ok"}
```

`build` changes on every deploy. If it doesn't, your new version isn't live (recheck step 6).

## 8. Sign in

Open `https://ucch.example.com`.

- **You left `ROOT_DOMAIN` empty:** the setup page asks for a setup code, your domain, and the admin's email and password. The code is at the end of the application's **Logs**, and changes on every restart. UCCH checks the domain, and lets you save it even if DNS is not ready.
- **You set `ROOT_DOMAIN`:** sign in with `DEFAULT_USER_EMAIL` and `DEFAULT_USER_PASSWORD`.

Change the domain later in **Settings → Admin → Integrations → Server address**, or with `ROOT_DOMAIN`, which always wins. If a wrong domain locks you out, set `ROOT_DOMAIN` and redeploy.

## 9. Auto deploy (optional)

**General → Auto Deploy: on**, so every push to `main` redeploys.

---

## Backups

In the application's **Schedules**, add a daily command:

```bash
ucch-backup
```

It saves to `/data/backups/`. Restore with `ucch-restore /data/backups/<timestamp>`.

That is the whole server. One workspace can also be backed up on its own, to
a `.ucchws` file that imports onto any UCCH server: **Workspace settings →
Backups**, or `ucch-workspace-export` and `ucch-workspace-import`. See
[documentation/nodes.md](documentation/nodes.md#backups-and-restore).

## Adding servers

Workspaces can live on other machines (VPSs, other Dokploy servers, office
desktops), each running a small `ucch-headless` container that dials out to
this one. Open **Settings → Admin → Servers → Add server** and follow the tab
for the machine: one command for Linux, a Compose service for Dokploy
(compose path `apps/headless/docker-compose.yml`), or PowerShell for Windows
with Docker Desktop. The server needs this app at its `https://` domain and
no open ports. Setup, placement, updates, backups and troubleshooting are in
[documentation/nodes.md](documentation/nodes.md).

## Remote access (optional)

To reach the server from a phone or another computer without a domain of its own, or from behind NAT, turn on **Settings → Admin → Remote access**. The server runs a Cloudflare Tunnel itself, and `cloudflared` is in the image. A quick tunnel needs no setup. A named tunnel needs a token from the Cloudflare dashboard, which you can paste in the UI or set as `UCCH_CONNECT_TUNNEL_TOKEN` with `UCCH_CONNECT_MODE=named` and `UCCH_CONNECT_PUBLIC_HOSTNAME`. Setup, pairing a device with a QR code, approving new devices and the security model are in [documentation/connect.md](documentation/connect.md).

## Don't

- Paste a new `.env.example` over a working server's environment. Its `ROOT_DOMAIN` is empty.
- Remove or rename the `ucch-data` volume, or run `docker volume prune` on the VPS. That deletes all your data.
- Change `SECRET_KEY` after the first start. Saved API keys stop working.
- Use `start-first` as the update order.

## Troubleshooting


| Problem                                                                         | Fix                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/data is not a mounted volume`                                                 | Add the volume (step 5), then deploy.                                                                                                                                                                                                                                                                       |
| New version doesn't show after deploy                                           | `build` in `/health` didn't change. Set stop-first (step 6) and deploy again.                                                                                                                                                                                                                               |
| `502 Bad Gateway`                                                               | Wait 2 minutes after deploy. Check the domain's port is `3000`.                                                                                                                                                                                                                                             |
| Certificate doesn't issue                                                       | DNS isn't pointing at the VPS yet, or Cloudflare's proxy (orange cloud) is on.                                                                                                                                                                                                                              |
| Preview URL fails with `SSL_ERROR_NO_CYPHER_OVERLAP` or a TLS handshake failure | The `*.ROOT_DOMAIN` record is proxied by Cloudflare (orange cloud). Its free certificate covers only one level (`*.example.com`), not `p8000-….ucch.example.com`. Set the record to **DNS only** and set up the wildcard certificate ([README → Live previews](README.md#live-previews-optional-one-time)). |
| Build runs out of memory                                                        | Use a VPS with 4 GB+ RAM, or add swap.                                                                                                                                                                                                                                                                      |
| `NEXT_PUBLIC_*` change has no effect                                            | Put it under **Environment → Build-time Arguments** and redeploy.                                                                                                                                                                                                                                           |


More detail (previews, GitHub sign-in, tuning): [README.md, "Deploying on Dokploy"](README.md#deploying-on-dokploy).

> **Security:** anyone who can sign in gets a shell in the container. Only give accounts to people you trust with the server.
