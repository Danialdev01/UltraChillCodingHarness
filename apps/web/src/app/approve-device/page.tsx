import { ApproveDeviceWaiting } from "@/components/approve-device-waiting"

/** `/approve-device`: a new device waiting to be approved (plan9 §E5). */
export default function ApproveDevicePage() {
  return (
    <div className="bg-background flex min-h-svh flex-col items-center justify-center p-6 md:p-10">
      <div className="w-full max-w-sm">
        <ApproveDeviceWaiting />
      </div>
    </div>
  )
}
