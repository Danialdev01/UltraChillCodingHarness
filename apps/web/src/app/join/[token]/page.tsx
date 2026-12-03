import { JoinPage } from "@/components/join-page"

/** An invite sent to one email address, `/join/{token}`: open to someone with no account yet. */
export default async function Page({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  return (
    <div className="bg-background flex min-h-svh flex-col items-center justify-center gap-6 p-6 md:p-10">
      <JoinPage token={token} />
    </div>
  )
}
