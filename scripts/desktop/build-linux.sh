#!/usr/bin/env bash
# Builds UCCH Native from this checkout and installs it for the current user:
#   bash scripts/desktop/build-linux.sh
# The steps of .github/workflows/desktop.yml for one Linux machine, without a
# release key: on Arch the app updates by running scripts/arch.sh itself
# (apps/desktop/src/update/source.ts); elsewhere, pull and run this again.
# The app asks which server to use; UCCH_DEFAULT_MAIN=https://... pre-fills the answer.
set -euo pipefail
cd "$(dirname "$0")/../.."
sha=$(git rev-parse HEAD)
# Always newer than the installed build, which otherwise keeps its own copy.
version=0.1.$(date +%s)
export NEXT_TELEMETRY_DISABLED=1

pnpm install --frozen-lockfile
rm -rf out dist-desktop
(cd apps/server && node build.mjs) & server=$!
(cd apps/headless && node build.mjs) & headless=$!
(cd packages/omp-bridge && node build.mjs) & bridge=$!
NEXT_PUBLIC_WS_ORIGIN='' NEXT_PUBLIC_BUILD_ID=$sha pnpm --filter @ucch/web build & web=$!
for job in $server $headless $bridge $web; do wait "$job"; done

for app in server headless; do
  pnpm --filter "@ucch/$app" --prod deploy --legacy "out/$app"
  rm -rf "out/$app/src" "out/$app/dist"
  cp -r "apps/$app/dist" "out/$app/dist"
done
cp -r packages/db/migrations out/server/migrations
cp -r packages/agent/doc-kit out/server/doc-kit
cp -r packages/omp-bridge/dist out/server/bridge

bash scripts/desktop/rebuild-native.sh out/server out/headless

pnpm exec tsx scripts/desktop/pack-app-layer.ts --sha "$sha" --version "$version" --platform linux-x64 \
  --server out/server --web apps/web/.next/standalone --headless out/headless --out dist-desktop
mkdir -p apps/desktop/app-layer
cp "dist-desktop/app-$sha-linux-x64.tar.gz" apps/desktop/app-layer/app-layer.tar.gz
cp dist-desktop/app-layer.json apps/desktop/app-layer/
cd apps/desktop
node build.mjs
pnpm exec electron-builder --config electron-builder.yml --publish never "-c.extraMetadata.version=$version"
install -Dm755 release/UCCH-linux-x64.AppImage "$HOME/.local/bin/UCCH.AppImage"
echo "Installed ~/.local/bin/UCCH.AppImage. Quit UCCH from its tray menu and start it again."
