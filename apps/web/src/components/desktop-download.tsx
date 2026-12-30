"use client"

import * as React from "react"
import { CheckIcon, CopyIcon, DownloadIcon } from "lucide-react"

import { LogoMark } from "@/components/logo-mark"
import { Button } from "@/components/ui/button"
import { desktopAssetUrl, detectDesktopOs, WINDOWS_PUBLISHED, type DesktopOs } from "@/lib/desktop-release"

const LABELS: Record<DesktopOs, string> = { windows: "Windows 10 and 11", linux: "Linux (AppImage)" }

/**
 * `/download` (plan14 §7): UCCH Native for this computer. The OS is read
 * from the browser and the button links straight to the newest GitHub
 * asset; the other OS stays one click away.
 */
export function DesktopDownload() {
  // Decided after mount: the server render cannot know the visitor's OS.
  const [os, setOs] = React.useState<DesktopOs | null>(null)
  const [detected, setDetected] = React.useState(false)
  const [origin, setOrigin] = React.useState("")
  React.useEffect(() => {
    setOs(detectDesktopOs(navigator.userAgent))
    setOrigin(window.location.origin)
    setDetected(true)
  }, [])

  const primary: DesktopOs = !WINDOWS_PUBLISHED ? "linux" : (os ?? "windows")
  const other: DesktopOs = primary === "windows" ? "linux" : "windows"
  const oneLiner = `curl -fsSL ${origin}/download/linux.sh | sh`

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col items-start gap-4">
        <LogoMark className="size-10" />
        <div className="space-y-2">
          <h1 className="text-2xl font-semibold tracking-tight text-balance">UCCH on your computer</h1>
          <p className="text-muted-foreground max-w-prose text-sm text-pretty">
            Your UCCH account in a window of its own: the same projects and sessions as in the browser. You can also
            let sessions run on this computer. It updates itself from GitHub.
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-3">
        {os === "windows" && !WINDOWS_PUBLISHED && (
          <p className="text-sm">The Windows version is coming later. Until then, use UCCH in your browser. The Linux version is below.</p>
        )}
        <Button size="lg" className="w-full sm:w-auto sm:self-start" render={<a href={desktopAssetUrl(primary)} />} disabled={!detected}>
          <DownloadIcon />
          Download for {LABELS[primary]}
        </Button>
        {detected && !os && <p className="text-muted-foreground text-xs">UCCH Native runs on {WINDOWS_PUBLISHED ? "Windows and Linux" : "Linux"}. macOS is not supported yet.</p>}
        {WINDOWS_PUBLISHED && (
          <a className="text-muted-foreground hover:text-foreground text-sm underline-offset-4 hover:underline" href={desktopAssetUrl(other)}>
            Download for {LABELS[other]} instead
          </a>
        )}
      </div>

      <section className="grid gap-6 border-t pt-6 sm:grid-cols-2">
        {WINDOWS_PUBLISHED && (
          <div className="space-y-2">
            <h2 className="text-sm font-medium">Windows</h2>
            <p className="text-muted-foreground text-sm text-pretty">
              Run the signed installer to install UCCH Native for your account. No administrator rights are required.
            </p>
          </div>
        )}
        <div className="space-y-2">
          <h2 className="text-sm font-medium">Linux</h2>
          <p className="text-muted-foreground text-sm text-pretty">
            <code className="font-mono text-xs">chmod +x UCCH-linux-x64.AppImage</code>, then run it. On Arch you may need FUSE 2 (
            <code className="font-mono text-xs">pacman -S fuse2</code>). Or install with one line:
          </p>
          <CopyLine text={oneLiner} />
        </div>
      </section>

      <p className="text-muted-foreground border-t pt-6 text-sm">
        After installing, open UCCH, enter your server&apos;s address and sign in as you do here.
      </p>
    </div>
  )
}

function CopyLine({ text }: { text: string }) {
  const [copied, setCopied] = React.useState(false)
  return (
    <div className="bg-muted/50 flex items-center gap-2 rounded-md border py-1 pr-1 pl-3">
      <code className="min-w-0 flex-1 truncate font-mono text-xs">{text}</code>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={copied ? "Copied" : "Copy command"}
        onClick={() =>
          void navigator.clipboard.writeText(text).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          })
        }
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </Button>
    </div>
  )
}
