import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";

import { ComputerPage } from "@/components/computer-page";
import { BootstrapSeed } from "@/lib/queries/bootstrap";
import { QueryProvider } from "@/lib/query-client";
import { RealtimeProvider } from "@/lib/realtime";
import { getBootstrap } from "@/lib/session";
import { ActiveWorkspaceProvider } from "@/lib/workspace-context";

export const metadata: Metadata = { title: "This device" };

/**
 * `/computer`: what only this computer's owner decides. UCCH Native shows it
 * from its local server, in Settings → This device. It is outside the app's
 * shell: there is nothing here to browse. No other server has the page.
 */
export default async function Page() {
  await connection();
  if (process.env.UCCH_NATIVE !== "1") notFound();
  const boot = await getBootstrap();
  if (!boot) notFound();
  return (
    <QueryProvider userId={boot.me.userId} buildId={boot.buildId}>
      <BootstrapSeed data={boot} />
      <ActiveWorkspaceProvider boot={boot}>
        <RealtimeProvider>
          <ComputerPage />
        </RealtimeProvider>
      </ActiveWorkspaceProvider>
    </QueryProvider>
  );
}
