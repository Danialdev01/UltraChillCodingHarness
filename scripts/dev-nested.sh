#!/usr/bin/env bash
# Run UCCH in development *inside* a UCCH project container:
#   pnpm dev:nested        (or: bash scripts/dev-nested.sh)
#
# `pnpm dev:up` assumes a laptop: Docker for the databases, and ports 3000/3001.
# Inside a UCCH container there is no Docker, the host harness already owns
# 3000, 3002 and 3100, and the shell inherits the host's own configuration
# (NODE_ENV=production, WORKSPACE_ROOT=/data/workspaces, MIGRATIONS_DIR, ...).
# Node's --env-file never overrides a variable that is already set, so a plain
# `pnpm dev` here would run against the host's workspaces and credentials.
#
# This script drops those inherited variables, loads the repository's .env
# (which wins), and starts:
#   server  :4001  API, /ws, and the UI streamed from next dev (WEB_UPSTREAM)
#   web     :4000  next dev
#   collab  :4002  Hocuspocus
# Open port 4001 in the live preview. Data lives in .dev-data/ (ignored).
set -euo pipefail
cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  echo "[dev-nested] no .env; create one from .env.development.example first" >&2
  exit 1
fi

# The host harness's settings, which must not reach the nested one.
unset NODE_ENV PORT HOST WEB_UPSTREAM WEB_STATIC_DIR MIGRATIONS_DIR DATA_DIR TASK_LOG_FILE LOG_DIR \
  WORKSPACE_ROOT CREDS_ROOT RUNTIMES_ROOT CODE_INDEX_ROOT DOC_KIT_DIR \
  ROOT_DOMAIN PUBLIC_SCHEME ENABLE_MYSQL AGENT_ALLOW_HOST_SHELL CODEX_SANDBOX \
  GITHUB_ALLOWED_ORGS GITHUB_ALLOWED_USERS BUILD_ID PG_SHARED_BUFFERS \
  PG_EFFECTIVE_CACHE_SIZE DATABASE_URL DEV_POSTGRES_URL DEV_MYSQL_URL

set -a
# shellcheck disable=SC1091
. ./.env
set +a

mkdir -p "$WORKSPACE_ROOT" "$CREDS_ROOT" "${RUNTIMES_ROOT:-.dev-data/runtimes}" "${CODE_INDEX_ROOT:-.dev-data/code-index}"

[ -d node_modules ] || pnpm install --frozen-lockfile

bridge=packages/omp-bridge/dist/omp-bridge.mjs
if [ ! -f "$bridge" ] || [ -n "$(find packages/omp-bridge/src packages/protocol/src -newer "$bridge" -name '*.ts' -print -quit)" ]; then
  echo "[dev-nested] building the omp-bridge bundle"
  pnpm --filter @ucch/omp-bridge build
fi

# Each service's output, also kept where the live-metrics URL reads it
# (apps/server/src/metrics-logs.ts). Started afresh each run: nothing rotates it here.
export LOG_DIR="${LOG_DIR:-$(dirname "$WORKSPACE_ROOT")/logs}"
mkdir -p "$LOG_DIR"/{server,web,collab}
LOG_DIR=$(cd "$LOG_DIR" && pwd)
keep() { tee "$LOG_DIR/$1/current"; }

pids=()
cleanup() { trap - INT TERM EXIT; kill "${pids[@]}" 2>/dev/null || true; wait 2>/dev/null || true; }
trap cleanup INT TERM EXIT

(cd apps/server && exec npx tsx watch src/index.ts) > >(keep server) 2>&1 & pids+=($!)
(cd apps/server && exec npx tsx watch src/collab.ts) > >(keep collab) 2>&1 & pids+=($!)
(cd apps/web && exec npx next dev --turbopack -p "${WEB_PORT:-4000}") > >(keep web) 2>&1 & pids+=($!)

echo "[dev-nested] server :$PORT (open this one), web :${WEB_PORT:-4000}, collab :${COLLAB_PORT:-3002}"
wait -n
