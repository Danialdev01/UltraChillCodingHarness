import type { Metadata } from "next"

import { DesktopDownload } from "@/components/desktop-download"

export const metadata: Metadata = { title: "Download UCCH" }

/** `/download`: UCCH Native for Windows and Linux (plan14 §7). */
export default function DownloadPage() {
  return (
    <div className="bg-background flex min-h-svh flex-col items-center justify-center p-6 md:p-10">
      <div className="w-full max-w-2xl">
        <DesktopDownload />
      </div>
    </div>
  )
}
