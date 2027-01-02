#!/usr/bin/env bash
# How long a message waits before its agent starts, on a throwaway server and database:
#
#   BENCH_PG=postgres://user:password@host:port .optimization/bench/agent-start.sh <server-dist> [agent-start.mjs options]
#
# The Claude CLI is scripts/load/fake-claude.mjs, which takes CLI_MS (1200) to load and
# answers at once: what is left is UCCH's own share. Port 4721.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../.." && pwd)
: "${BENCH_PG:?set BENCH_PG to postgres://user:password@host:port}"
dist=$(cd "${1:?server dist}" && pwd); shift
admin="$BENCH_PG/${BENCH_PG_ADMIN_DB:-dev}"
DB=ucch_start_load
B=$(mktemp -d /tmp/ucch-start-XXXXXX)
pid=
cleanup() {
  [ -z "$pid" ] || { kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; }
  psql "$admin" -qc "drop database if exists $DB with (force)" || true
  rm -rf -- "$B"
}
trap cleanup EXIT
psql "$admin" -qc "drop database if exists $DB with (force)" -c "create database $DB"
mkdir -p "$B/home"
env -i "PATH=$PATH" "HOME=$B/home" LANG=C.UTF-8 NODE_ENV=production \
  "DATABASE_URL=$BENCH_PG/$DB" "SECRET_KEY=$(printf 'ab%.0s' {1..32})" PORT=4721 HOST=127.0.0.1 \
  ROOT_DOMAIN=localhost PUBLIC_SCHEME=http PUBLIC_WEB_ORIGIN=http://127.0.0.1:4721 METRICS_TOKEN=start-bench-token-1234 \
  DEFAULT_USER_EMAIL=admin@load.test DEFAULT_USER_PASSWORD=load-password-123 AGENT_ALLOW_HOST_SHELL=true \
  "DATA_DIR=$B/data" "WORKSPACE_ROOT=$B/data/workspaces" "CREDS_ROOT=$B/data/creds" "BACKUP_DIR=$B/data/backups" \
  "RUNTIMES_ROOT=$B/data/runtimes" "HARNESS_ROOT=$B/data/harness" "CODE_INDEX_ROOT=$B/data/code-index" \
  "MIGRATIONS_DIR=$root/packages/db/migrations" "DOC_KIT_DIR=$root/packages/agent/doc-kit" \
  "CLAUDE_BIN=$root/scripts/load/fake-claude.mjs" "FAKE_CLAUDE_START_MS=${CLI_MS:-1200}" FAKE_CLAUDE_LENGTH=20 FAKE_CLAUDE_RATE=1000 \
  node --enable-source-maps "$dist/server.mjs" >"$B/server.log" 2>&1 & pid=$!
for _ in $(seq 600); do curl -fs -o /dev/null 127.0.0.1:4721/health && break; sleep 0.1; done
curl -fs -o /dev/null 127.0.0.1:4721/health || { tail -30 "$B/server.log"; exit 1; }
node "$here/agent-start.mjs" --workspaces "$B/data/workspaces" --repo "$root" "$@" || { grep -i '"level":50\|error' "$B/server.log" | tail -15 | cut -c1-600; exit 1; }
if [ -n "${KEEP_LOG:-}" ]; then cp "$B/server.log" "$KEEP_LOG"; fi
