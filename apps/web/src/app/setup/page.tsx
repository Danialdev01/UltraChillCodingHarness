import { SetupForm } from "@/components/setup-form"

/** `/setup`: a new server's domain and first account. The server sends everyone here until it is done. */
export default function SetupPage() {
  return (
    <main className="bg-background flex min-h-svh flex-col items-center justify-center p-6 md:p-10">
      <div className="w-full max-w-md">
        <SetupForm />
      </div>
    </main>
  )
}
