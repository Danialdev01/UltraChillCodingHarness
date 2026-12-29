import { psQuote, shQuote } from "./install.js";

/**
 * `ucch-node` (plan17 D9), the command the installer puts on a server: a thin
 * script over Docker Compose. What it knows about the node it asks the node's
 * own build inside the container (`apps/headless/src/cli.ts`); only Docker
 * itself is looked at from here.
 */

const USAGE = `usage: ucch-node <command>

  up [--main URL] [--name NAME]  install or start this server, and join
  status [--json]                what it is doing now
  doctor [--json]                find what keeps it from connecting
  logs [-f]                      the node's log
  update                         get the build main hands out, keeping the data
  restart                        stop it and start it again
  uninstall                      remove it`;

/** Where the node's build is, in the installer's image and in the full one. */
const BUNDLES = "/app/headless.mjs /app/headless/dist/headless.mjs";
/** Prints the bundle's path when it knows these commands: an older one would start a second node instead. */
const FIND_BUNDLE = `for f in ${BUNDLES}; do if grep -q UCCH_NODE_COMMAND "$f" 2>/dev/null; then echo "$f"; exit 0; fi; done; exit 3`;

export function nodeCommandSh(mainUrl: string): string {
  return `#!/bin/sh
# ucch-node: looks after the UCCH node on this machine. Written by the installer.
set -eu

DIR=\${UCCH_NODE_DIR:-/opt/ucch-node}
MAIN=${shQuote(mainUrl)}

usage() { cat <<'UCCH_USAGE'
${USAGE}
UCCH_USAGE
}
fail() { printf 'error: %s\\n' "$*" >&2; exit 1; }

SUDO=""
if [ "$(id -u)" != 0 ]; then
  command -v sudo >/dev/null 2>&1 || fail "run as root, or install sudo"
  SUDO="sudo"
fi
# Everything below may be running from \`curl | sh\`: nothing may read its input.
compose() { $SUDO docker compose --project-directory "$DIR" -f "$DIR/docker-compose.yml" "$@" </dev/null; }
setting() { $SUDO sed -n "s/^$1=//p" "$DIR/.env" 2>/dev/null | head -n 1; }
installed() { $SUDO test -f "$DIR/docker-compose.yml"; }
needs_install() { installed || fail "no node is installed in $DIR; run: ucch-node up"; }
running() { [ -n "$(compose ps -q --status running node 2>/dev/null)" ]; }

# Runs a command of the node's own build: in its container, or in a throwaway one when it is not running.
in_node() {
  if running; then how="exec -T"; else how="run --rm --no-deps -T"; fi
  bundle=$(compose $how node sh -c ${shQuote(FIND_BUNDLE)} 2>/dev/null) || fail "this node's build is too old for that, or is missing; run: ucch-node update"
  compose $how -e UCCH_DOCTOR_DOCKER="\${DOCKER_VERSION:-}" node node "$bundle" "$@"
}

install() {
  script=$($SUDO curl -fsSL "$1/api/nodes/install.sh") || fail "$1 could not be reached"
  shift
  printf '%s\\n' "$script" | $SUDO env UCCH_NODE_DIR="$DIR" sh -s -- "$@"
}

# Docker is what everything else runs in, so it is looked at from out here.
docker_problem() {
  problem=""
  if ! command -v docker >/dev/null 2>&1; then
    problem="Docker is not installed"; fix="Run: ucch-node up"
  elif ! DOCKER_VERSION=$($SUDO docker version --format '{{.Server.Version}}' 2>/dev/null) || [ -z "$DOCKER_VERSION" ]; then
    problem="Docker is installed but not running"; fix="Start it, for example: systemctl start docker"
  elif ! $SUDO docker compose version >/dev/null 2>&1; then
    problem="the Docker Compose plugin is missing"; fix="Install docker-compose-plugin"
  elif ! installed; then
    problem="no node is installed here"; fix="Run: ucch-node up"
  fi
  [ -n "$problem" ]
}

command=\${1:-help}
[ $# -gt 0 ] && shift
case "$command" in
  up)
    NAME=""; YES=""; UPDATER=""; WANTED="$MAIN"
    while [ $# -gt 0 ]; do
      case "$1" in
        --main) WANTED=\${2:-}; [ $# -gt 1 ] && shift ;;
        --name) NAME=\${2:-}; [ $# -gt 1 ] && shift ;;
        -y|--yes) YES=-y ;;
        --updater) UPDATER=--updater ;;
        *) fail "unknown option $1" ;;
      esac
      shift
    done
    WANTED=\${WANTED%/}
    case "$WANTED" in https://*|http://*) ;; *) fail "--main needs an address such as https://ucch.example.com" ;; esac
    if installed; then
      HAS=$(setting UCCH_MAIN_URL)
      [ "$HAS" = "$WANTED" ] || [ "$WANTED" = "$MAIN" ] || fail "this server belongs to $HAS; run ucch-node uninstall first"
      compose up -d
      in_node wait
    else
      set --
      [ -n "$NAME" ] && set -- "$@" --name "$NAME"
      install "$WANTED" $YES $UPDATER "$@"
    fi
    ;;
  wait) needs_install; in_node wait ;;
  status) needs_install; in_node status "$@" ;;
  doctor)
    if docker_problem; then
      if [ "\${1:-}" = --json ]; then
        printf '{"v":1,"at":"%s","version":"unknown","system":"%s","checks":[{"id":"docker","status":"fail","detail":"%s","fix":"%s"}]}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(uname -srm)" "$problem" "$fix"
      else
        printf 'FAIL  Docker     %s\\n                 → %s\\n' "$problem" "$fix"
      fi
      exit 1
    fi
    in_node doctor "$@"
    ;;
  logs) needs_install; compose logs --tail 200 "$@" node ;;
  update) needs_install; HAS=$(setting UCCH_MAIN_URL); install "\${HAS:-$MAIN}" -y ;;
  restart) needs_install; compose restart node; in_node wait ;;
  uninstall)
    needs_install
    printf "Also delete this node's data (its workspaces and cached logins)? [y/N] "
    read -r reply || reply=n
    case "$reply" in
      y|Y|yes)
        compose down -v
        # Only what the installer put there.
        for f in docker-compose.yml .env update.sh ucch-node build/Dockerfile build/package.json build/headless.mjs; do $SUDO rm -f "$DIR/$f"; done
        $SUDO rmdir "$DIR/build" "$DIR" 2>/dev/null || true
        $SUDO rm -f /usr/local/bin/ucch-node
        ;;
      *) compose down ;;
    esac
    echo "Stopped. Revoke the server in Admin → Servers if it is not coming back."
    ;;
  help|-h|--help) usage ;;
  *) usage >&2; exit 2 ;;
esac
`;
}

export function nodeCommandPs1(mainUrl: string): string {
  return `# ucch-node for Windows: looks after the UCCH node on this machine. Written by the installer.
# Compose writes its progress to the error stream, which Windows PowerShell 5.1
# would take for a failure under 'Stop': exit codes are looked at instead.
$ErrorActionPreference = 'Continue'
$PSNativeCommandUseErrorActionPreference = $false
$Main = ${psQuote(mainUrl)}
$Dir = if ($env:UCCH_NODE_DIR) { $env:UCCH_NODE_DIR } else { Join-Path $env:ProgramData 'ucch-node' }
$ComposeFile = Join-Path $Dir 'docker-compose.yml'
$EnvFile = Join-Path $Dir '.env'
$Command = if ($args.Count) { [string]$args[0] } else { 'help' }
$Rest = @($args | Select-Object -Skip 1)

function Stop-With($message) { [Console]::Error.WriteLine("error: $message"); exit 1 }
function Invoke-Compose { docker compose --project-directory $Dir -f $ComposeFile @args }
function Test-Installed { if (-not (Test-Path $ComposeFile)) { Stop-With 'no node is installed here; run: ucch-node up' } }
function Get-Setting($name) { Get-Content $EnvFile | Where-Object { $_ -like "$name=*" } | Select-Object -First 1 | ForEach-Object { $_.Substring($name.Length + 1) } }
function Install-Node($from) { Invoke-Expression (Invoke-WebRequest -UseBasicParsing -ErrorAction Stop -Uri "$from/api/nodes/install.ps1").Content }

# Runs a command of the node's own build: in its container, or in a throwaway one when it is not running.
function Invoke-Node {
  $how = if (Invoke-Compose ps -q --status running node 2>$null) { @('exec', '-T') } else { @('run', '--rm', '--no-deps', '-T') }
  $bundle = $null
  foreach ($file in ${psQuote(BUNDLES)}.Split(' ')) {
    Invoke-Compose @how node grep -q UCCH_NODE_COMMAND $file 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { $bundle = $file; break }
  }
  if (-not $bundle) { Stop-With "this node's build is too old for that, or is missing; run: ucch-node update" }
  Invoke-Compose @how -e "UCCH_DOCTOR_DOCKER=$script:DockerVersion" node node $bundle @args
}

function Find-DockerProblem {
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { return @('Docker Desktop is not installed', 'Install it: https://docs.docker.com/desktop/setup/install/windows-install/') }
  $script:DockerVersion = docker version --format '{{.Server.Version}}' 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $script:DockerVersion) { return @('Docker Desktop is not running', 'Start Docker Desktop') }
  if (-not (Test-Path $ComposeFile)) { return @('no node is installed here', 'Run: ucch-node up') }
}

switch ($Command) {
  'up' {
    $wanted = $Main
    for ($i = 0; $i -lt $Rest.Count; $i++) {
      if ($Rest[$i] -eq '--main') { $i++; $wanted = ([string]$Rest[$i]).TrimEnd('/') }
      elseif ($Rest[$i] -eq '--name') { $i++; $env:UCCH_NODE_NAME = $Rest[$i] }
      else { Stop-With "unknown option $($Rest[$i])" }
    }
    if ($wanted -notmatch '^https?://') { Stop-With '--main needs an address such as https://ucch.example.com' }
    if (Test-Path $ComposeFile) {
      $has = Get-Setting 'UCCH_MAIN_URL'
      if ($has -ne $wanted -and $wanted -ne $Main) { Stop-With "this server belongs to $has; run ucch-node uninstall first" }
      Invoke-Compose up -d
      Invoke-Node wait
    } else { Install-Node $wanted }
  }
  'wait' { Test-Installed; Invoke-Node wait }
  'status' { Test-Installed; Invoke-Node status @Rest }
  'doctor' {
    $problem = Find-DockerProblem
    if ($problem) {
      if ($Rest -contains '--json') {
        [ordered]@{ v = 1; at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'); version = 'unknown'; system = [Environment]::OSVersion.VersionString; checks = @([ordered]@{ id = 'docker'; status = 'fail'; detail = $problem[0]; fix = $problem[1] }) } | ConvertTo-Json -Depth 4
      } else { Write-Output "FAIL  Docker     $($problem[0])"; Write-Output "                 -> $($problem[1])" }
      exit 1
    }
    Invoke-Node doctor @Rest
  }
  'logs' { Test-Installed; Invoke-Compose logs --tail 200 @Rest node }
  'update' { Test-Installed; Install-Node (Get-Setting 'UCCH_MAIN_URL') }
  'restart' { Test-Installed; Invoke-Compose restart node; Invoke-Node wait }
  'uninstall' {
    Test-Installed
    $reply = Read-Host "Also delete this node's data (its workspaces and cached logins)? [y/N]"
    if ($reply -match '^(y|yes)$') {
      Invoke-Compose down -v
      foreach ($file in 'docker-compose.yml', '.env', 'build/Dockerfile', 'build/package.json', 'build/headless.mjs') { Remove-Item -ErrorAction SilentlyContinue (Join-Path $Dir $file) }
    } else { Invoke-Compose down }
    Write-Output 'Stopped. Revoke the server in Admin, Servers if it is not coming back.'
  }
  'help' { Write-Output @'
${USAGE}
'@ }
  default { [Console]::Error.WriteLine('unknown command; run: ucch-node help'); exit 2 }
}
exit $LASTEXITCODE
`;
}
