import { cookies } from "next/headers";
import { notFound } from "next/navigation";

import { AdminPage } from "@/components/admin-page";
import { PageContainer } from "@/components/layout/page-container";
import { isAdminPageId } from "@/lib/sections";
import { getBootstrap, getWorkspaceStorage, listWorkspaces, pickActiveWorkspace } from "@/lib/session";
import { WORKSPACE_COOKIE_NAME } from "@/lib/workspace-cookie";

/** One page of Admin, at /admin/{page}: only for an admin of the application. */
export default async function Page({ params }: { params: Promise<{ page: string }> }) {
  const { page } = await params;
  if (!isAdminPageId(page)) notFound();
  if (!(await getBootstrap())?.me.isServerAdmin) notFound();

  if (page === "usage") {
    // Outside any workspace's address, so the one these figures are for is
    // the last one open. Storage walks every project directory, so only
    // this page pays for it.
    const workspaces = await listWorkspaces();
    const active = pickActiveWorkspace(workspaces, (await cookies()).get(WORKSPACE_COOKIE_NAME)?.value);
    const storage = active ? await getWorkspaceStorage(active.id) : null;
    // A board, not a form: the cards sit side by side up to a wide screen.
    return (
      <div className="flex flex-1 flex-col">
        <div className="mx-auto flex w-full max-w-[1400px] flex-col px-4 pt-6 pb-16 sm:px-8 sm:pt-7">
          <AdminPage page={page} storage={storage} />
        </div>
      </div>
    );
  }

  return (
    // Users is a table of every account, Servers the fleet and the Docker
    // host's containers: as wide as Members & roles. The rest are forms,
    // bounded so a label and its field stay close.
    <PageContainer width={page === "users" || page === "servers" ? "wide" : "prose"}>
      <AdminPage page={page} storage={null} />
    </PageContainer>
  );
}
