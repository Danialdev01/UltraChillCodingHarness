#!/usr/bin/env bash
# Package the server the way the Dockerfile's server-build stage does, then
# start it and the collab service against an empty database:
#   SMOKE_DATABASE_URL=postgres://... pnpm smoke:server
#
# A development checkout resolves packages the image does not have, so types
# and tests can pass on a server that crashes on start. This runs what ships.
# The database is migrated: give it a scratch one, never a real one.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${SMOKE_DATABASE_URL:?set SMOKE_DATABASE_URL to an empty scratch database}"

port=${SMOKE_PORT:-4310}
collab_port=$((port + 1))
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
  tail -n 40 "$out/server.log" "$out/collab.log" >&2 || true
  exit 1
}

"${run[@]}" node "$out/server/dist/server.mjs" >"$out/server.log" 2>&1 & server=$!; pids+=("$server")
"${run[@]}" node "$out/server/dist/collab.mjs" >"$out/collab.log" 2>&1 & collab=$!; pids+=("$collab")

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

# A crash just after start counts too.
sleep 5
kill -0 "$server" 2>/dev/null || fail "the server exited after start"
kill -0 "$collab" 2>/dev/null || fail "the collab service exited after start"
echo "[smoke] packaged server and collab are healthy: $(cat "$out/health")"
