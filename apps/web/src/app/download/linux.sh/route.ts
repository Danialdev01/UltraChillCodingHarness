import { linuxInstallScript } from "@/lib/desktop-release"

/** `GET /download/linux.sh` (plan14 §7): the optional one-line Linux install. */
export function GET() {
  return new Response(linuxInstallScript(), {
    headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "public, max-age=300" },
  })
}
