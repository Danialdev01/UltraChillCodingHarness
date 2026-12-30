/**
 * Where UCCH Native's installers live (plan14 §6, §7): fixed asset names on
 * the rolling `desktop-latest` GitHub release, so a link never needs the API.
 */
export const RELEASE_REPO = process.env.NEXT_PUBLIC_UCCH_RELEASE_REPO ?? "Danialdev01/UltraChillCodingHarness"

export const DESKTOP_ASSETS = {
  windows: "UCCH-windows-x64-setup.exe",
  linux: "UCCH-linux-x64.AppImage",
} as const

/** Turn on once a signed Windows installer is on the release (documentation/nodes.md, Desktop releases); until then the link leads nowhere. */
export const WINDOWS_PUBLISHED: boolean = false

export type DesktopOs = keyof typeof DESKTOP_ASSETS

export function desktopAssetUrl(os: DesktopOs, repo: string = RELEASE_REPO): string {
  return `https://github.com/${repo}/releases/download/desktop-latest/${DESKTOP_ASSETS[os]}`
}

/** The visitor's OS from a user agent: Windows, Linux, or neither (macOS, phones). */
export function detectDesktopOs(userAgent: string): DesktopOs | null {
  if (/Android|iPhone|iPad|CrOS/i.test(userAgent)) return null
  if (/Windows/i.test(userAgent)) return "windows"
  if (/Linux|X11/i.test(userAgent)) return "linux"
  return null
}

/** `curl -fsSL <origin>/download/linux.sh | sh`: the AppImage into ~/.local/bin plus a menu entry. */
export function linuxInstallScript(repo: string = RELEASE_REPO): string {
  const url = desktopAssetUrl("linux", repo)
  return `#!/bin/sh
# UCCH Native for Linux: downloads the AppImage into ~/.local/bin and adds a menu entry.
set -eu
BIN="\${XDG_BIN_HOME:-$HOME/.local/bin}"
APPS="\${XDG_DATA_HOME:-$HOME/.local/share}/applications"
mkdir -p "$BIN" "$APPS"
echo "Downloading UCCH..."
curl -fL --progress-bar -o "$BIN/UCCH.AppImage.part" "${url}"
mv "$BIN/UCCH.AppImage.part" "$BIN/UCCH.AppImage"
chmod +x "$BIN/UCCH.AppImage"
cat > "$APPS/ucch.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=UCCH
Comment=UltraChillCodingHarness on this computer
Exec=$BIN/UCCH.AppImage %U
Terminal=false
Categories=Development;
DESKTOP
if ! ldconfig -p 2>/dev/null | grep -q libfuse.so.2; then
  echo "Note: AppImages need FUSE 2. On Arch: sudo pacman -S fuse2 (or run with --appimage-extract-and-run)."
fi
echo "Installed: $BIN/UCCH.AppImage. Open UCCH from your app menu and sign in."
`
}
