# UCCH Connect: remote access, pairing and device approval

UCCH Connect lets you reach your UCCH server from a phone or another computer. You don't open a port, set up a reverse proxy or get a certificate. The server runs a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) (`cloudflared`) itself. The tunnel connects outward to Cloudflare's edge and serves the server's own loopback port. The design follows t3code's T3 Connect, without the hosted relay ([plan 9](plan/plan9.md)).

It has three parts:

| Part | Where | What it does |
| --- | --- | --- |
| Tunnel | Settings → Admin → Remote access | Gives the server a public HTTPS address: a random `trycloudflare.com` address, or your own hostname. |
| Pairing | Settings → Account → Devices → Pair a device | A QR code or link that signs another device in to your account. It works once and expires after five minutes. |
| Approval | Settings → Admin → Remote access → Approve new devices | A new device that signs in waits, showing a six-character code, until one of the account's devices approves it. |

## Turning on the tunnel

You need to be a server admin. That means an account listed in `SERVER_ADMIN_EMAILS`, or, when that is empty, any workspace owner or admin.

### Quick tunnel

A quick tunnel needs no Cloudflare account. Its address changes every time the tunnel starts.

1. Open **Settings → Admin → Remote access**.
2. Under **Tunnel**, choose **Quick tunnel** and click **Save**.
3. Click **Start**. Within a few seconds the status becomes **Connected** and the public address appears with a QR code.

Cloudflare limits quick tunnels and offers them for trying things out, so use a named tunnel for everyday use.

### Named tunnel (your own hostname)

1. In the Cloudflare dashboard, open **Zero Trust → Networks → Tunnels** and click **Create a tunnel**. Choose **Cloudflared** and give the tunnel a name.
2. On the **Install connector** step, copy the token: the long `eyJ…` string after `--token`. You don't need to install anything, because UCCH runs `cloudflared` itself.
3. Add a **public hostname** to the tunnel, such as `ucch.example.com`, and set its service to `HTTP` `localhost:3000`. Use the port the UCCH server listens on (`PORT`). In the container that is 3000.
4. In UCCH, open **Settings → Admin → Remote access**, choose **Named tunnel**, enter the hostname and paste the token. Saving a token asks for your password again. The token is stored encrypted with `SECRET_KEY` and is never shown again.
5. Click **Start**.

### Without the UI

Environment variables override the stored settings, and the page shows those fields read-only:

| Variable | Meaning |
| --- | --- |
| `CONNECT_MODE` | `off`, `quick` or `named`. |
| `CONNECT_TUNNEL_TOKEN` | The named tunnel's token. |
| `CONNECT_PUBLIC_HOSTNAME` | The named tunnel's hostname. |
| `CLOUDFLARED_PATH` | The `cloudflared` binary. When it is unset, the first `cloudflared` on `PATH` is used. The container sets it. |

In `docker-compose.yml` these are passed through as `UCCH_CONNECT_MODE`, `UCCH_CONNECT_TUNNEL_TOKEN` and `UCCH_CONNECT_PUBLIC_HOSTNAME`.

A saved tunnel starts again by itself when the server restarts. A quick tunnel gets a new address each time.

### When it won't start

| The page says | Why | What to do |
| --- | --- | --- |
| DEV_AUTH_BYPASS is on | Everyone reaching the server would be signed in as the dev user. | Turn off `DEV_AUTH_BYPASS`. The tunnel never runs with it on. |
| No server admin can sign in | No admin has a password or GitHub login, so nobody could sign in remotely to manage the server. | Set a password under Settings → Account. |
| cloudflared not installed | No binary was found. | Install `cloudflared`, or set `CLOUDFLARED_PATH`. The container image includes it. |
| Stopped after errors | `cloudflared` crashed 10 times in 10 minutes. The last error line is shown. | Check the token and the hostname, then click **Start** again. |

The status also shows **HTTP/2** when QUIC kept failing (for example on a network that blocks UDP 7844). After three failed QUIC attempts the server switches to HTTP/2 and stays on it.

## Pairing a device

1. On a device that is already signed in, open **Settings → Account → Devices** and click **Pair a device**.
2. Choose **Full access** or **Read only**, and optionally give the device a name. Full access asks for your password again.
3. Scan the QR code with the new device's camera, or open the link on it.

The new device is signed in right away. The link works once and expires after five minutes, and the dialog shows when it has been used. When the tunnel is running, the link points at the tunnel. Otherwise it points at the server's usual address, and the dialog warns you if that address only works locally.

The token is in the link's fragment (`/pair#…`). Browsers never send the fragment to a server, so the token doesn't appear in any access log. The server stores only its hash.

## Approving new devices

Turn on **Approve new devices** and choose which sign-ins it applies to:

- **Sign-ins through remote access**, the default: only sign-ins that come through the tunnel.
- **Every sign-in.**

A device the gate holds back is taken to `/approve-device` after signing in. That page shows a six-character code and waits. A device the gate holds back cannot use the API, open a socket or see any data. Approve it from any device already signed in to the same account:

- In the prompt that appears in the app, or
- Under **Settings → Account → Devices**, where it is marked **Waiting for approval** and shows its code.

**Deny** signs it out. A device nobody approves within 10 minutes is removed, and has to sign in again.

There are two exceptions:

- A device paired with a QR code is approved already, because the pairing link came from an approved device.
- An account with no approved device at all is let in, because nobody could approve it.

## Signing devices out

- **Settings → Account → Devices** signs out one device, or all the others. The device's open sockets close at once.
- **Settings → Admin → Remote access → Sign out all remote devices** signs out every session, on every account, that came through the tunnel or a pairing link.
- **Stopping the tunnel** does not sign anyone out. Their sessions work again when the tunnel is back.

Each device in the list is tagged **via remote access** or **via pairing**.

## Security model

- **Exposure.** The tunnel forwards only to the server's own loopback port (`http://127.0.0.1:$PORT`), never to another host or port. Making the server reachable from the internet means anyone who can sign in gets what that account gets, including terminals and agents that run on the machine. Read [plan 8](plan/plan8.md)'s P0 finding on shared execution identity before you turn it on, use strong passwords, and consider turning on approval for new devices.
- **Confidentiality.** Cloudflare ends TLS at its edge and can read the traffic, as with T3 Connect. There is no end-to-end encryption.
- **Client addresses.** For a request the tunnel carried, the visitor's address is Cloudflare's `CF-Connecting-IP`. The server accepts that header only for requests that come from loopback, are addressed to the tunnel's hostname, and carry `cf-ray`. Login throttling and rate limits see real visitors, not 127.0.0.1.
- **Cookies and origins.** Cookies set over the tunnel are `Secure`, even when the server itself is plain HTTP. The tunnel's origin is accepted for state-changing requests only while the tunnel is up.
- **Secrets.** The tunnel token is stored encrypted, passed to `cloudflared` in its environment rather than on its command line, and removed from logs and from the error line the page shows.

## Limitations

- Preview addresses of running apps (`p{port}-{hash}.ROOT_DOMAIN`) are not reachable through the tunnel.
- GitHub sign-in returns to the server's usual address (`ROOT_DOMAIN`). Through the tunnel, sign in with a password or pair the device.
- The `cloudflared` binary in the image is amd64 only, like the rest of the image.

## Development

The tunnel never runs with `DEV_AUTH_BYPASS`. To try it locally:

1. Turn the bypass off and give an admin account a password.
2. Set `WEB_UPSTREAM=http://127.0.0.1:3000` so the server's own port (3001) serves the web app too.
3. Install `cloudflared`, or set `CLOUDFLARED_PATH`.
4. Start the tunnel from the settings page.

A page opened through the tunnel connects its WebSocket to the tunnel's own address, even when `NEXT_PUBLIC_WS_ORIGIN` is set for local development.

## Later

These ideas are recorded and not built:

- A wildcard hostname on a named tunnel, so preview addresses work remotely.
- A `TunnelProvider` interface, with Tailscale Serve/Funnel and ngrok adapters.
- A self-hosted relay with an account directory, so one sign-in can reach several UCCH servers. This would be T3 Connect's own model, with a signed mint step and bootstrap credentials bound to each device's key.
- Web push for approval requests, so a phone can approve a new device without UCCH open.
