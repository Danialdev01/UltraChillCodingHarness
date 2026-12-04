/**
 * What Settings → Admin → Servers → Add server shows (plan10 I2–I5): the one
 * command for a VPS or Linux desktop, the PowerShell one for Windows, a compose
 * file for anyone who prefers it, and the steps for Dokploy.
 *
 * The installer needs nothing but Docker on the node. It fetches the node's
 * build context -- the bundled `headless.mjs`, its Dockerfile and runtime
 * package.json -- from main, unless main names a ready image to pull.
 */

export interface InstallContext {
  /** Main's public origin, as nodes will dial it. */
  mainUrl: string;
  token: string;
  name: string;
  /** A registry image to pull instead of building locally. */
  image: string | null;
  insecure: boolean;
}

/** Single-quoted for POSIX sh: the only character that needs care is the quote itself. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function envFile(ctx: InstallContext): string {
  return [
    `UCCH_MAIN_URL=${ctx.mainUrl}`,
    `UCCH_JOIN_TOKEN=${ctx.token}`,
    `UCCH_NODE_NAME=${ctx.name.replace(/[\r\n]/g, " ")}`,
    ...(ctx.insecure ? ["UCCH_ALLOW_INSECURE_MAIN=1"] : []),
    ...(ctx.image ? [`UCCH_HEADLESS_IMAGE=${ctx.image}`] : []),
    "",
  ].join("\n");
}

/**
 * The updater sidecar's loop (plan10 B8), saved beside the compose file as
 * `update.sh`. It runs only with the `updater` compose profile, the one
 * container given the Docker socket: when the node writes
 * `/data/run/update-requested` (Settings → Admin → Servers → Update), it
 * fetches the new build from main or pulls the image, and recreates the node.
 */
export function updaterScript(): string {
  return `#!/bin/sh
# UCCH node updater (plan10 B8). Runs in the \`updater\` sidecar; see docker-compose.yml.
cd /node
while :; do
  if [ -f /data/run/update-requested ]; then
    rm -f /data/run/update-requested
    MAIN=$(sed -n 's/^UCCH_MAIN_URL=//p' .env | head -n 1)
    IMAGE=$(sed -n 's/^UCCH_HEADLESS_IMAGE=//p' .env | head -n 1)
    echo "update requested; main is $MAIN"
    if [ -z "$IMAGE" ] && [ -d build ]; then
      ok=1
      for f in Dockerfile package.json headless.mjs; do
        wget -qO "build/$f.new" "$MAIN/api/nodes/dist/$f" && mv "build/$f.new" "build/$f" || ok=0
      done
      [ "$ok" = 1 ] && docker compose build --pull node && docker compose up -d --no-deps node
    else
      docker compose pull node && docker compose up -d --no-deps node
    fi
  fi
  sleep 5
done
`;
}

/** The compose file the installer writes: builds from `./build` unless an image is named. */
export function nodeCompose(ctx: Pick<InstallContext, "image">): string {
  return `# A UCCH headless node (plan10). Settings live in .env beside this file.
name: ucch-node
services:
  node:
    image: \${UCCH_HEADLESS_IMAGE:-ucch-headless:local}
${ctx.image ? "" : "    build: ./build\n"}    init: true
    restart: unless-stopped
    env_file: .env
    volumes:
      - ucch-node-data:/data
    tmpfs:
      - /run/ucch:mode=0700,size=64m,uid=1000,gid=1000
  # One-click updates from the Servers page (plan10 B8). Off unless .env has
  # COMPOSE_PROFILES=updater: this container holds the Docker socket.
  updater:
    profiles: ["updater"]
    image: docker:27-cli
    restart: unless-stopped
    entrypoint: ["sh", "/node/update.sh"]
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - .:/node
      - ucch-node-data:/data
volumes:
  ucch-node-data:
`;
}

export function installSh(ctx: InstallContext): string {
  const main = shQuote(ctx.mainUrl);
  return `#!/bin/sh
# UCCH node installer (plan10 I3). Safe to run again: it updates the node and
# keeps its data. \`sh install.sh --uninstall\` stops it.
set -eu

MAIN=${main}
DIR=\${UCCH_NODE_DIR:-/opt/ucch-node}
YES=0
UNINSTALL=0
UPDATER=0
for arg in "$@"; do
  case "$arg" in
    -y|--yes) YES=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --updater) UPDATER=1 ;;
  esac
done

say() { printf '\\033[1m==>\\033[0m %s\\n' "$*"; }
fail() { printf 'error: %s\\n' "$*" >&2; exit 1; }
ask() {
  [ "$YES" = 1 ] && return 0
  printf '%s [y/N] ' "$1"
  read -r reply </dev/tty || return 1
  case "$reply" in y|Y|yes) return 0 ;; *) return 1 ;; esac
}

SUDO=""
if [ "$(id -u)" != 0 ]; then
  command -v sudo >/dev/null 2>&1 || fail "run as root, or install sudo"
  SUDO="sudo"
fi

if [ "$UNINSTALL" = 1 ]; then
  [ -f "$DIR/docker-compose.yml" ] || fail "no node installed in $DIR"
  if ask "Also delete this node's data (its workspaces and cached logins)?"; then
    (cd "$DIR" && $SUDO docker compose down -v)
  else
    (cd "$DIR" && $SUDO docker compose down)
  fi
  say "Stopped. Revoke the node in Settings → Admin → Servers if it is not coming back."
  exit 0
fi

if ! command -v docker >/dev/null 2>&1; then
  ask "Docker is not installed. Install it with Docker's official script?" || fail "Docker is required"
  curl -fsSL https://get.docker.com | $SUDO sh
fi
$SUDO docker compose version >/dev/null 2>&1 || fail "the Docker Compose plugin is required (docker compose)"

say "Installing the UCCH node in $DIR"
$SUDO mkdir -p "$DIR/build"
$SUDO chmod 700 "$DIR"
fetch() { $SUDO curl -fsSL "$MAIN/api/nodes/$1" -o "$2"; }
fetch "compose.yml${ctx.image ? "?image=1" : ""}" "$DIR/docker-compose.yml"
fetch dist/update.sh "$DIR/update.sh"
if [ ! -f "$DIR/.env" ] || ! grep -q '^UCCH_MAIN_URL=' "$DIR/.env"; then
  $SUDO sh -c "umask 077; cat > '$DIR/.env'" <<'UCCH_ENV'
${envFile(ctx)}UCCH_ENV
fi
# One-click updates: a sidecar with the Docker socket. Opt-in, asked once.
if ! grep -q '^UCCH_UPDATER=' "$DIR/.env"; then
  if [ "$UPDATER" = 1 ] || { [ "$YES" = 0 ] && ask "Allow updating this node from the Servers page? (gives an updater container the Docker socket)"; }; then
    printf 'COMPOSE_PROFILES=updater\nUCCH_UPDATER=1\n' | $SUDO tee -a "$DIR/.env" >/dev/null
  else
    echo 'UCCH_UPDATER=0' | $SUDO tee -a "$DIR/.env" >/dev/null
  fi
fi
${ctx.image ? "" : `fetch dist/Dockerfile "$DIR/build/Dockerfile"
fetch dist/package.json "$DIR/build/package.json"
fetch dist/headless.mjs "$DIR/build/headless.mjs"
`}
cd "$DIR"
${ctx.image ? "$SUDO docker compose pull" : "$SUDO docker compose build --pull"}
$SUDO docker compose up -d

say "Waiting for the node to join"
i=0
while [ $i -lt 60 ]; do
  if $SUDO docker compose logs node 2>/dev/null | grep -q 'connected to main'; then
    # The token is spent: it never needs to sit on this disk again.
    $SUDO sed -i 's/^UCCH_JOIN_TOKEN=.*/UCCH_JOIN_TOKEN=/' "$DIR/.env"
    say "Joined. This server now appears in Settings → Admin → Servers."
    exit 0
  fi
  i=$((i + 1))
  sleep 2
done
$SUDO docker compose logs --tail 30 node || true
fail "the node did not connect within two minutes (see the log above)"
`;
}

export function installPs1(ctx: InstallContext): string {
  return `# UCCH node installer for Windows (plan10 I5). Needs Docker Desktop with the
# WSL 2 backend. Run in PowerShell:  irm <this url> | iex
$ErrorActionPreference = 'Stop'
$Main = ${psQuote(ctx.mainUrl)}
$Dir = Join-Path $env:ProgramData 'ucch-node'

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  throw 'Docker Desktop is not installed: https://docs.docker.com/desktop/setup/install/windows-install/'
}
docker compose version | Out-Null

New-Item -ItemType Directory -Force -Path (Join-Path $Dir 'build') | Out-Null
function Fetch($path, $out) { Invoke-WebRequest -UseBasicParsing -Uri "$Main/api/nodes/$path" -OutFile $out }
Fetch 'compose.yml${ctx.image ? "?image=1" : ""}' (Join-Path $Dir 'docker-compose.yml')
$envPath = Join-Path $Dir '.env'
if (-not (Test-Path $envPath)) {
  @'
${envFile(ctx)}'@ | Set-Content -NoNewline -Encoding ascii $envPath
}
${ctx.image ? "" : `Fetch 'dist/Dockerfile' (Join-Path $Dir 'build/Dockerfile')
Fetch 'dist/package.json' (Join-Path $Dir 'build/package.json')
Fetch 'dist/headless.mjs' (Join-Path $Dir 'build/headless.mjs')
`}
Push-Location $Dir
try {
  ${ctx.image ? "docker compose pull" : "docker compose build --pull"}
  docker compose up -d
  for ($i = 0; $i -lt 60; $i++) {
    if ((docker compose logs node 2>$null) -match 'connected to main') {
      (Get-Content $envPath) -replace '^UCCH_JOIN_TOKEN=.*', 'UCCH_JOIN_TOKEN=' | Set-Content -Encoding ascii $envPath
      Write-Host 'Joined. Turn on "Start Docker Desktop when you sign in" so the node comes back after a restart.'
      return
    }
    Start-Sleep -Seconds 2
  }
  docker compose logs --tail 30 node
  throw 'The node did not connect within two minutes.'
} finally { Pop-Location }
`;
}

export interface InstallInstructions {
  token: string;
  expiresAt: string;
  /** VPS and Linux desktop. */
  command: string;
  /** Windows, PowerShell. */
  powershell: string;
  compose: string;
  env: string;
  dokploy: string[];
}

export function instructions(ctx: InstallContext, expiresAt: Date): InstallInstructions {
  const q = new URLSearchParams({ token: ctx.token, name: ctx.name });
  return {
    token: ctx.token,
    expiresAt: expiresAt.toISOString(),
    command: `curl -fsSL '${ctx.mainUrl}/api/nodes/install.sh?${q}' | sh`,
    powershell: `irm '${ctx.mainUrl}/api/nodes/install.ps1?${q}' | iex`,
    compose: nodeCompose(ctx),
    env: envFile(ctx),
    dokploy: [
      "In Dokploy, open the project for this server and create a Compose service.",
      "Provider: this UCCH repository. Compose path: apps/headless/docker-compose.yml.",
      `Environment: UCCH_MAIN_URL=${ctx.mainUrl} and UCCH_JOIN_TOKEN=${ctx.token}${ctx.insecure ? " and UCCH_ALLOW_INSECURE_MAIN=1" : ""}.`,
      "Deploy, and wait for this server to show as online here.",
      "Then clear UCCH_JOIN_TOKEN in Dokploy's Environment tab: it is spent and is not needed again.",
    ],
  };
}
