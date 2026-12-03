import { JoinSkeleton } from "@/components/join-page"

export default function Loading() {
  return (
    <div className="bg-background flex min-h-svh flex-col items-center justify-center gap-6 p-6 md:p-10">
      <JoinSkeleton />
    </div>
  )
}
