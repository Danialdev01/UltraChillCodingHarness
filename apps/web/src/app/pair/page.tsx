import { DeviceSignInApprove } from "@/components/device-sign-in-approve"
import { PairRedeem } from "@/components/pair-redeem"

/**
 * `/pair#<token>`: a pairing link opened on the new device (plan9 §D3).
 * `/pair?device=<code>`: approving a UCCH Native desktop's sign-in (plan14 §1).
 */
export default async function PairPage({ searchParams }: { searchParams: Promise<{ device?: string | string[] }> }) {
  const device = (await searchParams).device
  const code = typeof device === "string" ? device : null
  return (
    <div className="bg-background flex min-h-svh flex-col items-center justify-center p-6 md:p-10">
      <div className="w-full max-w-sm">{code ? <DeviceSignInApprove code={code} /> : <PairRedeem />}</div>
    </div>
  )
}
