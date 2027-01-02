# The API

Another application can do your project work in UCCH and follow it, with your API key.

- **API URL:** `https://<your-ucch-host>/api/v1`. It is the same for everyone; the key says who you are.
- **Key:** make one in Settings → API access. It is shown once.
- **Description for generators:** `GET /api/v1/openapi.json` (no key needed).

```bash
export UCCH=https://ucch.example.com/api/v1
curl -H "Authorization: Bearer $UCCH_API_KEY" $UCCH/status
```

This is for a UCCH server. The desktop app's own local server answers only its window.

## What a key can do

| Access | Can |
|---|---|
| Read only | every `GET`, live events included |
| Read & write | also change projects, files, git, tasks and notes, and run agents and terminals |

A key has your role in each workspace, and no more. No key can change your account, sign devices in, read stored secrets (such as the values of a project's environment variables), approve an agent's use of one, manage keys or webhooks, or manage the server. Sign in for those.

**Treat a read & write key like a password.** It can run agents and terminals, so it reaches whatever your projects' code can, including secrets that code is given. Keep it on your app's server, never in a web page.

A key stops at once when you revoke it, and its open streams close.

## Limits and errors

A key may make 600 requests a minute and hold 10 event streams. Beyond that the answer is 429; wait for the seconds in `Retry-After` when it is given.

The routes below answer errors as `{"error": "what went wrong", "code": "..."}`:

| Status | `code` | Meaning |
|---|---|---|
| 400 | `invalid` | something in the request is wrong; `error` says what |
| 401 | `unauthorized` | no key, or one that no longer works |
| 403 | `forbidden` | your key or role does not allow it |
| 404 | `not_found` | it is not there, or not yours to see |
| 409 | `conflict` | not possible now, such as a session whose folder is still being made |
| 429 | `rate_limited` | too many requests or streams |

## Run an agent

```bash
# Find a project's hash
curl -H "Authorization: Bearer $UCCH_API_KEY" $UCCH/workspaces
curl -H "Authorization: Bearer $UCCH_API_KEY" $UCCH/workspaces/WORKSPACE_ID/projects

# Start a session with a first prompt
curl -X POST -H "Authorization: Bearer $UCCH_API_KEY" -H "Content-Type: application/json" \
  -d '{"title": "Fix login", "baseBranch": "main", "prompt": {"text": "Fix the failing login test"}}' \
  $UCCH/projects/PROJECT_HASH/sessions
```

`baseBranch` gives the session a branch and folder of its own, **but only if you have turned on Settings → Preferences → New branch for every session**. It is off by default. Without it, the session works in the project's folder and `session.branch` is `null`.

The answer has the `session` and, when you sent a prompt, `prompt.sent`. **If `sent` is false the session still exists:** send the prompt again to it rather than making another.

| Request | Does |
|---|---|
| `GET /sessions?status=running&project=HASH` | lists sessions; page with `cursor` from `nextCursor` |
| `GET /sessions/ID` | its state, latest turn, cost, and `pending` questions |
| `GET /sessions/ID/messages` | the newest prompts and answers; `after` or `before` a `seq` pages |
| `POST /sessions/ID/messages` | sends a prompt: `text`, and optionally `provider`, `model`, `effort`, `mode` |
| `POST /sessions/ID/cancel` | stops the turn |
| `POST /sessions/ID/permissions/REQUEST_ID` | `{"behavior": "allow"}` or `"deny"`, with an optional `message` |
| `POST /sessions/ID/choices/REQUEST_ID` | `{"optionId": "..."}`, from the choice's `options` |
| `POST /commands` | any other [command](./reference.md#commands), such as `{"type": "thread.compact", "threadId": "..."}` |

**A prompt sent twice runs twice.** If a request times out, read `/sessions/ID/messages` before you send it again.

Everything else the app does over REST is under the same URL: `/api/v1/projects/HASH/files` is the app's `/api/projects/HASH/files`. [reference.md](./reference.md#http-api) lists them all. Only the routes in the OpenAPI file are kept stable.

### Projects and their questions

These are the app's own routes, under `/api/v1` like the others. They may change.

| Request | Does |
|---|---|
| `GET /workspaces/ID/project-board` | the workspace's projects by stage, with task progress and live sessions |
| `PATCH /projects/HASH/board` | changes a card: `stage`, `before`, `type`, `description`, `goal`, `link` |
| `GET /workspaces/ID/orchestrators` | each project's Orchestrator and its staff sessions |
| `POST /projects/HASH/orchestrator` | the project's Orchestrator, made if there is none; prompt it like any session |
| `GET /enquiries`, `GET /projects/HASH/enquiries` | what waits for an answer |

## Follow what happens

**Ask:** `GET /status` counts what is running, queued and waiting, lists those sessions, and gives today's usage. `GET /account/quotas` says what is left of your AI limits, and `GET /me/usage-report?range=month` what was used.

**Listen:** `GET /events` stays open and sends each event as it happens (Server-Sent Events).

```bash
curl -N -H "Authorization: Bearer $UCCH_API_KEY" "$UCCH/events?types=agent.turn_completed,agent.permission_requested"
```

```
event: agent.turn_completed
data: {"seq":42,"at":"...","projectId":"...","sessionId":"...","event":{"type":"agent.turn_completed", ...}}
```

- With no filter it covers every project you can open. `workspace=ID`, `project=HASH` or `session=ID` narrows it.
- `types` takes [event types](./reference.md#events) separated by commas; `agent.*` is a group.
- **Checks may come after the end.** `agent.turn_completed` with `checksPending` is followed by `agent.checks_finished`, which has the result (`gate`), or `cancelled`.
- **One session's stream resumes.** Its messages have ids: reconnect with the last one as `Last-Event-ID` and nothing is missed. It also carries the answer as it is written (`agent.text_delta`).
- **A wider stream is live only.** After reconnecting, ask `/status` for what changed meanwhile.
- A comment line arrives every 15 seconds. Hearing nothing for longer means the connection is gone.

## Webhooks

UCCH can call your app instead. Add an address in Settings → API access → Webhooks, and copy the signing secret, which is shown once.

```json
{
  "id": "0b7c...",
  "event": "turn.completed",
  "createdAt": "2027-01-04T09:30:00.000Z",
  "workspaceId": "...",
  "project": { "id": "...", "hash": "...", "name": "shop" },
  "session": { "id": "...", "hash": "..." },
  "url": "https://ucch.example.com/...",
  "data": { "turnId": "...", "stopReason": "end_turn", "costUsd": 0.12 }
}
```

The events are `session.created`, `turn.started`, `turn.completed`, `turn.failed`, `permission.requested`, `choice.requested`, `run.waiting`, `run.finished`, `review.completed` and `review.failed`; `test` is the test button's. Subagents' sessions are left out. A notice never holds prompts, answers, session titles, code or error text: ask the API for those with your key.

- **Answer with a 2xx status within 10 seconds,** and do slow work after. Redirects are not followed.
- **A failure is tried again** 8 times over about a day. After 20 deliveries in a row fail completely, the webhook is paused until you turn it on.
- **A notice can arrive twice or out of order.** Its `id` (also `UCCH-Delivery`) stays the same: ignore one you have seen.
- **A notice can be missed** if the server stops at the wrong moment. `/status` and the session's history are the reliable record.
- The address must be public and use `https://`.

### Check the signature

`UCCH-Signature` is `t=<unix seconds>,v1=<hex>`: the HMAC-SHA256 of `<t>.<body>` with your secret. Use the body exactly as it arrived, before parsing it, and refuse old times.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function fromUcch(secret, header, rawBody) {
  const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? "") ?? [];
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.`).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(v1, "hex"));
}
```

```python
import hashlib, hmac, re, time

def from_ucch(secret: str, header: str, raw_body: bytes) -> bool:
    match = re.fullmatch(r"t=(\d+),v1=([0-9a-f]{64})", header or "")
    if not match or abs(time.time() - int(match[1])) > 300:
        return False
    expected = hmac.new(secret.encode(), match[1].encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, match[2])
```
