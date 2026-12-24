#!/usr/bin/env bash
# Rebuilds the native modules of deployed apps for Electron:
#   bash scripts/desktop/rebuild-native.sh out/server out/headless
set -euo pipefail
cd "$(dirname "$0")/../.."
# cpu-features generates this file in its install script, which pnpm does not
# run. The rebuild also visits the workspace's own copy.
for dir in node_modules/.pnpm "${@/%//node_modules/.pnpm}"; do
  for module in "$dir"/cpu-features@*/node_modules/cpu-features; do
    [ -d "$module" ] || continue
    (cd "$module" && node buildcheck.js > buildcheck.gypi)
  done
done
electron=$(node -p "require('./apps/desktop/node_modules/electron/package.json').version")
for dir in "$@"; do
  npx --yes @electron/rebuild --version "$electron" --module-dir "$dir" --force
done
