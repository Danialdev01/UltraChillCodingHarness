#!/usr/bin/env bash
# Starts or stops a production-mode UCCH for measuring, on a throwaway database.
#
#   target.sh db                          create the scratch database (name must end in _load)
#   target.sh up <server-dist> <web-dist> start both; prints the start-up time
#   target.sh seed                        users, projects and a long chat
#   target.sh down                        stop both
#   target.sh drop                        drop the scratch database and its files
#
# Needs BENCH_PG (a postgres:// URL of a server where the user may create databases,
# without a database name). Ports 4711 (server) and 4712 (web).
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
B=${BENCH_DIR:-/tmp/ucch-opt}
: "${BENCH_PG:?set BENCH_PG to postgres://user:password@host:port}"
DB=ucch_opt_load
KEY=$(printf 'ab%.0s' {1..32})
mkdir -p "$B/data" "$B/home"
envs=(env -i "PATH=$PATH" "HOME=$B/home" LANG=C.UTF-8 NODE_ENV=production)
case ${1:?} in
db) psql "$BENCH_PG/${BENCH_PG_ADMIN_DB:-dev}" -qAtc "select 1 from pg_database where datname='$DB'" | grep -q 1 || psql "$BENCH_PG/${BENCH_PG_ADMIN_DB:-dev}" -qc "create database $DB" ;;
drop) psql "$BENCH_PG/${BENCH_PG_ADMIN_DB:-dev}" -qc "drop database if exists $DB"; rm -rf -- "$B/data" "$B/home" ;;
down)
  for f in server web; do [ -f "$B/$f.pid" ] && kill "$(cat "$B/$f.pid")" 2>/dev/null || true; done
  for _ in $(seq 40); do curl -s -o /dev/null --max-time 1 127.0.0.1:4711/health || break; sleep 0.25; done
  rm -f "$B"/{server,web}.pid ;;
up)
  s=$(cd "$2" && pwd); w=$(cd "$3" && pwd)
  t0=$(date +%s%3N)
  "${envs[@]}" "DATABASE_URL=$BENCH_PG/$DB" "SECRET_KEY=$KEY" PORT=4711 HOST=127.0.0.1 ROOT_DOMAIN=localhost PUBLIC_SCHEME=http \
    PUBLIC_WEB_ORIGIN=http://127.0.0.1:4711 WEB_UPSTREAM=http://127.0.0.1:4712 "WEB_STATIC_DIR=$w/static" \
    DEFAULT_USER_EMAIL=admin@load.test DEFAULT_USER_PASSWORD=load-password-123 AGENT_ALLOW_HOST_SHELL=true \
    "DATA_DIR=$B/data" "WORKSPACE_ROOT=$B/data/workspaces" "CREDS_ROOT=$B/data/creds" "BACKUP_DIR=$B/data/backups" \
    "RUNTIMES_ROOT=$B/data/runtimes" "HARNESS_ROOT=$B/data/harness" "CODE_INDEX_ROOT=$B/data/code-index" \
    "MIGRATIONS_DIR=$root/packages/db/migrations" "DOC_KIT_DIR=$root/packages/agent/doc-kit" \
    CLAUDE_BIN="$root/scripts/load/fake-claude.mjs" OPENROUTER_BASE_URL=http://127.0.0.1:4010/api/v1 \
    node --enable-source-maps "$s/server.mjs" >"$B/server.log" 2>&1 & echo $! >"$B/server.pid"
  "${envs[@]}" HOSTNAME=127.0.0.1 PORT=4712 SERVER_ORIGIN=http://127.0.0.1:4711 \
    node --max-old-space-size=1024 "$w/standalone/apps/web/server.js" >"$B/web.log" 2>&1 & echo $! >"$B/web.pid"
  for _ in $(seq 600); do curl -fs -o /dev/null 127.0.0.1:4711/health && break; sleep 0.05; done
  curl -fs -o /dev/null 127.0.0.1:4711/health || { tail -30 "$B/server.log"; exit 1; }
  echo "server healthy after $(( $(date +%s%3N) - t0 )) ms"
  for _ in $(seq 100); do curl -fs -o /dev/null 127.0.0.1:4711/login && break; sleep 0.1; done ;;
seed)
  (cd "$root/apps/server" && "${envs[@]}" "HOME=$HOME" LOADTEST_ALLOW_SEED=1 "LOAD_OUT=$B/out" "SECRET_KEY=$KEY" \
    "DATABASE_URL=$BENCH_PG/$DB" pnpm exec tsx scripts/seed-load.ts --users 5 --projects 20 --url http://127.0.0.1:4711)
  psql "$BENCH_PG/$DB" -v ON_ERROR_STOP=1 -qAt -f "$(dirname "$0")/seed.sql" >"$B/out/routes.txt"
  cat "$B/out/routes.txt" ;;
esac
