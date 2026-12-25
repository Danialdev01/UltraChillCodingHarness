#!/usr/bin/env bash
# Installs, updates or removes UCCH on Arch Linux, for the current user:
#   bash scripts/arch.sh install      the released app, or a build from source if there is none
#   bash scripts/arch.sh uninstall    the app only; add --purge to delete its data too
#   bash scripts/arch.sh help
set -euo pipefail

REPO=${UCCH_RELEASE_REPO:-Danialdev01/UltraChillCodingHarness}
RELEASE=${UCCH_RELEASE_URL:-https://github.com/$REPO/releases/download/desktop-latest}
ASSET=UCCH-linux-x64.AppImage

BIN=$HOME/.local/bin
DATA=${XDG_DATA_HOME:-$HOME/.local/share}
CONFIG=${XDG_CONFIG_HOME:-$HOME/.config}
CACHE=${XDG_CACHE_HOME:-$HOME/.cache}
APP=$BIN/UCCH.AppImage
LINK=$BIN/ucch
DESKTOP=$DATA/applications/ucch.desktop
ICON=$DATA/icons/hicolor/512x512/apps/ucch.png
SOURCE=$CACHE/ucch/source
# Electron names the data folder after the package; the second is the product name.
DATA_DIRS=("$CONFIG/@ucch/desktop" "$CONFIG/UCCH")

say() { printf '\033[1;36m::\033[0m %s\n' "$*"; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'HELP'
Usage: arch.sh <command> [options]

  install            Install UCCH, or update it to the newest version
    --source         Build from source even if there is a release
  uninstall          Remove UCCH; projects and settings on this computer stay
    --purge          Also delete its data: local projects, database, logins, keys
    --yes            Do not ask before deleting data
HELP
}

# Installs the pacman packages that are missing.
need() {
  local missing
  missing=$(pacman -T "$@" || true)
  [ -z "$missing" ] && return
  say "Installing packages: ${missing//$'\n'/ }"
  # shellcheck disable=SC2086
  sudo pacman -S --needed $missing
}

# The pid of a running UCCH, from Electron's lock (a link to "<host>-<pid>").
running() {
  local dir lock pid
  for dir in "${DATA_DIRS[@]}"; do
    lock=$(readlink "$dir/SingletonLock" 2>/dev/null) || continue
    pid=${lock##*-}
    # The lock outlives a crash, and its number may since belong to something else.
    if [[ $pid =~ ^[0-9]+$ ]] && grep -qai ucch "/proc/$pid/cmdline" 2>/dev/null; then
      echo "$pid"
      return
    fi
  done
}

quit_app() {
  local pid
  pid=$(running)
  [ -n "$pid" ] || return 0
  say "Closing UCCH"
  kill "$pid"
  for _ in $(seq 30); do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 1
  done
  die "UCCH is still running. Quit it from its tray menu, then try again."
}

# Downloads the release into $APP. Returns 1 when none is published.
install_release() {
  local tmp status want got
  tmp=$(mktemp -d)
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" EXIT
  status=$(curl -sSL -o "$tmp/latest.yml" -w '%{http_code}' "$RELEASE/latest-linux.yml") || die "Could not reach GitHub. Check your connection."
  [ "$status" = 404 ] && return 1
  [ "$status" = 200 ] || die "GitHub answered HTTP $status. Try again later."
  want=$(sed -n 's/^sha512: *//p' "$tmp/latest.yml" | tr -d "'\"\r")
  [ -n "$want" ] || die "The release has no checksum."
  say "Downloading UCCH $(sed -n 's/^version: *//p' "$tmp/latest.yml")"
  curl -fL --progress-bar -o "$tmp/$ASSET" "$RELEASE/$ASSET" || die "The download failed."
  got=$(openssl dgst -sha512 -binary "$tmp/$ASSET" | base64 -w0)
  [ "$got" = "$want" ] || die "The download does not match its checksum. Nothing was installed."
  # Staged beside the target, so the last step is one rename.
  install -Dm755 "$tmp/$ASSET" "$APP.new" || die "Could not write to $BIN."
  mv -f "$APP.new" "$APP" || die "Could not write to $BIN."
}

install_source() {
  local dir
  need git nodejs npm pnpm python make gcc
  dir=$(cd "$(dirname "${BASH_SOURCE[0]:-.}")/.." 2>/dev/null && pwd) || dir=
  if [ -f "$dir/scripts/desktop/build-linux.sh" ]; then
    say "Building this checkout: $dir"
  else
    dir=$SOURCE
    if [ -d "$dir/.git" ]; then
      git -C "$dir" fetch --depth 1 origin main
      git -C "$dir" reset --hard FETCH_HEAD
    else
      git clone --depth 1 "https://github.com/$REPO.git" "$dir"
    fi
  fi
  bash "$dir/scripts/desktop/build-linux.sh"
}

add_to_menu() {
  local tmp
  ln -sf "$APP" "$LINK"
  # The icon comes out of the app itself; unpacking needs no FUSE.
  tmp=$(mktemp -d)
  if (cd "$tmp" && "$APP" --appimage-extract resources/icon.png) >/dev/null 2>&1; then
    install -Dm644 "$tmp/squashfs-root/resources/icon.png" "$ICON"
  fi
  rm -rf "$tmp"
  mkdir -p "$(dirname "$DESKTOP")"
  cat >"$DESKTOP" <<ENTRY
[Desktop Entry]
Type=Application
Name=UCCH
Comment=UltraChillCodingHarness on this computer
Exec="$APP" %U
Icon=ucch
Terminal=false
Categories=Development;
ENTRY
  refresh_menu
}

refresh_menu() {
  update-desktop-database -q "$DATA/applications" 2>/dev/null || true
  gtk-update-icon-cache -qtf "$DATA/icons/hicolor" 2>/dev/null || true
}

do_install() {
  local source=0 from_source=0
  for arg in "$@"; do
    case $arg in
      --source) source=1 ;;
      *) usage >&2; die "Unknown option: $arg" ;;
    esac
  done
  [ "$(uname -m)" = x86_64 ] || die "UCCH is built for x86_64 only."
  command -v pacman >/dev/null || die "This script is for Arch Linux."
  need curl openssl fuse2

  if [ "$source" = 1 ]; then
    from_source=1
  elif ! install_release; then
    say "No release is published yet, so UCCH is built from source. This takes a while."
    from_source=1
  fi
  if [ "$from_source" = 1 ]; then install_source; fi
  add_to_menu

  say "Installed. Open UCCH from your app menu, or run: ucch"
  case ":$PATH:" in *":$BIN:"*) ;; *) say "$BIN is not in your PATH, so the full command is $LINK" ;; esac
  if [ "$from_source" = 1 ]; then say "A source build cannot update itself. To update it, pull and run this again."; fi
  if [ -n "$(running)" ]; then say "UCCH is open: quit it from its tray menu and start it again to use this version."; fi
}

do_uninstall() {
  local purge=0 yes=0 answer dir
  for arg in "$@"; do
    case $arg in
      --purge) purge=1 ;;
      --yes) yes=1 ;;
      *) usage >&2; die "Unknown option: $arg" ;;
    esac
  done
  if [ "$purge" = 1 ] && [ "$yes" = 0 ]; then
    say "This deletes UCCH's data on this computer for good: its database and chats, logins, keys, and projects kept in:"
    printf '     %s\n' "${DATA_DIRS[@]}"
    read -rp "Type 'delete' to go on: " answer || true
    [ "${answer:-}" = delete ] || die "Cancelled. Nothing was removed."
  fi
  quit_app
  rm -f "$APP" "$APP.new" "$DESKTOP" "$ICON"
  # Only our own link: another program could be called ucch.
  if [ "$(readlink "$LINK" 2>/dev/null)" = "$APP" ]; then rm -f "$LINK"; fi
  rm -rf "$SOURCE" "$CACHE/@ucchdesktop-updater"
  rmdir "$CACHE/ucch" 2>/dev/null || true
  refresh_menu
  if [ "$purge" = 1 ]; then
    rm -rf "${DATA_DIRS[@]}"
    rmdir "$CONFIG/@ucch" 2>/dev/null || true
    say "UCCH and its data are removed."
    return
  fi
  say "UCCH is removed."
  for dir in "${DATA_DIRS[@]}"; do
    if [ -d "$dir" ]; then say "Your data is still in $dir. To delete it: arch.sh uninstall --purge"; fi
  done
}

[ "$(id -u)" != 0 ] || [ -n "${UCCH_ALLOW_ROOT:-}" ] || die "Run this as your own user, not root. It asks for sudo when it needs it."
command=${1:-help}
[ $# -gt 0 ] && shift
case $command in
  install | update) do_install "$@" ;;
  uninstall | remove) do_uninstall "$@" ;;
  help | -h | --help) usage ;;
  *) usage >&2; die "Unknown command: $command" ;;
esac
