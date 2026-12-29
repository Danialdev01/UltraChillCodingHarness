#!/usr/bin/env bash
# Package the server the way the Dockerfile's server-build stage does, then
# start it and the collab service against an empty database:
#   SMOKE_DATABASE_URL=postgres://... pnpm smoke:server
#
# A development checkout resolves packages the image does not have, so types
# and tests can pass on a server that crashes on start. This runs what ships.
# The database is migrated: give it a scratch one, never a real one.
# Beside it, a server with no address in its environment is set up the way a
# person does it, with the code from its log, on an embedded database of its own.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${SMOKE_DATABASE_URL:?set SMOKE_DATABASE_URL to an empty scratch database}"

port=${SMOKE_PORT:-4310}
collab_port=$((port + 1))
setup_port=$((port + 2))
out=$(mktemp -d)
pids=()
cleanup() {
  kill "${pids[@]}" 2>/dev/null || true
  wait 2>/dev/null || true
  rm -rf -- "$out"
}
trap cleanup EXIT

(cd apps/server && node build.mjs)
pnpm --filter @ucch/server --prod deploy --legacy "$out/server"
rm -rf "$out/server/src" "$out/server/dist"
cp -r apps/server/dist "$out/server/dist"
cp -r packages/db/migrations "$out/server/migrations"
cp -r packages/agent/doc-kit "$out/server/doc-kit"
mkdir -p "$out/data" "$out/home"

# An empty environment, so nothing set on this machine hides a missing setting.
run=(env -i "PATH=$PATH" "HOME=$out/home" LANG=C.UTF-8 NODE_ENV=production
  "DATABASE_URL=$SMOKE_DATABASE_URL" "SECRET_KEY=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d " \n")"
  "PORT=$port" HOST=127.0.0.1 "COLLAB_PORT=$collab_port" "COLLAB_API_ORIGIN=http://127.0.0.1:$port"
  DEFAULT_USER_EMAIL=smoke@example.com DEFAULT_USER_PASSWORD=smoke-test-password
  ROOT_DOMAIN=smoke.localhost "PUBLIC_WEB_ORIGIN=http://127.0.0.1:$port"
  "DATA_DIR=$out/data" "WORKSPACE_ROOT=$out/data/workspaces" "CREDS_ROOT=$out/data/creds"
  "BACKUP_DIR=$out/data/workspace-backups" "RUNTIMES_ROOT=$out/data/runtimes"
  "HARNESS_ROOT=$out/data/harness" "CODE_INDEX_ROOT=$out/data/code-index"
  "MIGRATIONS_DIR=$out/server/migrations" "DOC_KIT_DIR=$out/server/doc-kit")

fail() {
  echo "[smoke] $1" >&2
  tail -n 40 "$out"/*.log >&2 || true
  exit 1
}

"${run[@]}" node "$out/server/dist/server.mjs" >"$out/server.log" 2>&1 & server=$!; pids+=("$server")
"${run[@]}" node "$out/server/dist/collab.mjs" >"$out/collab.log" 2>&1 & collab=$!; pids+=("$collab")

# The same, with everything that names an address or an account taken away.
"${run[@]}" env -u ROOT_DOMAIN -u PUBLIC_WEB_ORIGIN -u DEFAULT_USER_EMAIL -u DEFAULT_USER_PASSWORD \
  "PORT=$setup_port" DATABASE_DRIVER=pglite "DATABASE_URL=file://$out/setup-db" "DATA_DIR=$out/setup" \
  "WORKSPACE_ROOT=$out/setup/workspaces" "CREDS_ROOT=$out/setup/creds" "RUNTIMES_ROOT=$out/setup/runtimes" \
  "HARNESS_ROOT=$out/setup/harness" "CODE_INDEX_ROOT=$out/setup/code-index" \
  node "$out/server/dist/server.mjs" >"$out/setup.log" 2>&1 & setup=$!; pids+=("$setup")

healthy=
for _ in $(seq 60); do
  kill -0 "$server" 2>/dev/null || fail "the server exited on start"
  kill -0 "$collab" 2>/dev/null || fail "the collab service exited on start"
  if curl -fsS "http://127.0.0.1:$port/health" >"$out/health" 2>/dev/null && grep -q "collab listening" "$out/collab.log"; then
    healthy=1
    break
  fi
  sleep 1
done
[ -n "$healthy" ] || fail "not healthy after 60 seconds"

# Signing in reads and writes the migrated schema.
curl -fsS -o /dev/null -X POST "http://127.0.0.1:$port/api/auth/login" \
  -H "content-type: application/json" -H "origin: http://127.0.0.1:$port" \
  -d '{"email":"smoke@example.com","password":"smoke-test-password"}' || fail "signing in failed"

# First setup: the code from the log, then the account it made, at the address it saved.
code=
for _ in $(seq 60); do
  kill -0 "$setup" 2>/dev/null || fail "the server with no address exited on start"
  code=$(grep -o 'setup code: [A-Z0-9-]*' "$out/setup.log" | head -n 1 | cut -d' ' -f3) || true
  [ -n "$code" ] && break
  sleep 1
done
[ -n "$code" ] || fail "no setup code in the log"
origin="http://127.0.0.1:$setup_port"
post() { curl -sS -o "$out/reply" -w '%{http_code}' -X POST "$origin$1" -H "content-type: application/json" -H "origin: $origin" -d "$2"; }
curl -fsS "$origin/api/setup" | grep -q '"required":true' || fail "setup is not asked for"
[ "$(post /api/setup "{\"code\":\"WRONG\",\"origin\":\"$origin\"}")" = 403 ] || fail "a wrong setup code was not refused"
[ "$(post /api/setup/check "{\"code\":\"$code\",\"origin\":\"$origin\"}")" = 200 ] && grep -q '"app":"ok"' "$out/reply" || fail "the address check failed: $(cat "$out/reply")"
[ "$(post /api/setup "{\"code\":\"$code\",\"origin\":\"$origin\",\"email\":\"setup@example.com\",\"password\":\"smoke-test-password\"}")" = 200 ] || fail "setup failed: $(cat "$out/reply")"
[ "$(post /api/auth/login '{"email":"setup@example.com","password":"smoke-test-password"}')" = 200 ] || fail "signing in after setup failed: $(cat "$out/reply")"
curl -fsS "$origin/api/setup" | grep -q '"required":false' || fail "setup is still open"
curl -fsS "http://127.0.0.1:$port/api/setup" | grep -q '"required":false' || fail "a server set up by its environment asks for setup"

# A crash just after start counts too.
sleep 5
kill -0 "$server" 2>/dev/null || fail "the server exited after start"
kill -0 "$collab" 2>/dev/null || fail "the collab service exited after start"
echo "[smoke] packaged server and collab are healthy: $(cat "$out/health")"
