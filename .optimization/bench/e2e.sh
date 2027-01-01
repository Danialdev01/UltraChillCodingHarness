#!/usr/bin/env bash
# Runs Playwright specs against the target:  e2e.sh session-stage.spec.ts [...]
cd "$(dirname "$0")/../../apps/web"
B=${BENCH_DIR:-/tmp/ucch-opt}; IFS='|' read -r ws p long short <"$B/out/routes.txt"
export E2E_BASE_URL=http://127.0.0.1:4711 E2E_API=http://127.0.0.1:4711 E2E_CHROME=${E2E_CHROME:-/usr/bin/chromium}
export E2E_CHAT=/$ws/p/$p/$short E2E_CHAT_B=/$ws/p/$p/$long
E2E_SESSION=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).users[0].cookie.split(";")[0].replace(/^ucch_session=/,"")' "$B/out/sessions.json") \
  exec pnpm exec playwright test --output="$B/pw" "$@"
