import { SetupSkeleton } from "@/components/page-skeletons"

export default function Loading() {
  return (
    <main className="bg-background flex min-h-svh flex-col items-center justify-center p-6 md:p-10">
      <div className="w-full max-w-md">
        <SetupSkeleton />
      </div>
    </main>
  )
}
