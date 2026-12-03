import { PairRedeem } from "@/components/pair-redeem"

/** `/pair#<token>`: a pairing link opened on the new device (plan9 §D3). */
export default function PairPage() {
  return (
    <div className="bg-background flex min-h-svh flex-col items-center justify-center p-6 md:p-10">
      <div className="w-full max-w-sm">
        <PairRedeem />
      </div>
    </div>
  )
}
