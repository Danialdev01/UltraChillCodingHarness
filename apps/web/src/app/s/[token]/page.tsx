import { SharedFilesPage } from "@/components/shared-files-page"

/** A share link, `/s/{token}`: no session needed for a public one. */
export default async function Page({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  return <SharedFilesPage token={token} />
}
