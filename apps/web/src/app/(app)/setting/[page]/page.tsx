import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";

import { PageContainer } from "@/components/layout/page-container";
import { SettingsPage } from "@/components/settings-page";
import { isSettingsPageId, settingsPageHref } from "@/lib/sections";
import { isAdminSettingsPage } from "@/lib/settings-index";
import {
  getWorkspaceStorage,
  getBootstrap,
  listProjects,
  listWorkspaces,
  pickActiveWorkspace,
} from "@/lib/session";
import { WORKSPACE_COOKIE_NAME } from "@/lib/workspace-cookie";

/** One page of Settings, at /setting/{page}. */
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ page: string }>;
  searchParams: Promise<{ type?: string | string[] }>;
}) {
  const { page } = await params;
  // The defaults are on Preferences; old bookmarks follow them.
  if (page === "default") redirect(settingsPageHref("preferences"));
  // AI and Git Provider were tabs of one Providers page; old links follow them.
  if (page === "providers") {
    redirect(settingsPageHref((await searchParams).type === "git" ? "git-provider" : "ai-provider"));
  }
  if (!isSettingsPageId(page)) notFound();
  // Settings → Admin is only for an admin of the application.
  if (isAdminSettingsPage(page) && !(await getBootstrap())?.me.isServerAdmin) notFound();

  // Outside any workspace's address, so the one these figures are for is
  // the last one open.
  const workspaces = await listWorkspaces();
  const jar = await cookies();
  const requested = jar.get(WORKSPACE_COOKIE_NAME)?.value;
  const active = pickActiveWorkspace(workspaces, requested);
  // Storage walks every project directory, so only the page that shows it
  // pays for it.
  const [storage, projects] = active
    ? await Promise.all([page === "usage" ? getWorkspaceStorage(active.id) : null, listProjects(active.id)])
    : [null, []];

  if (page === "usage") {
    // A board, not a form: the cards sit side by side up to a wide screen.
    return (
      <div className="flex flex-1 flex-col">
        <div className="mx-auto flex w-full max-w-[1400px] flex-col px-4 pt-6 pb-16 sm:px-8 sm:pt-7">
          <SettingsPage page={page} workspace={active ?? null} storage={storage} projects={[]} />
        </div>
      </div>
    );
  }

  if (page === "ai-provider" || page === "git-provider") {
    // Their own frame: the providers card lays a list beside a detail panel,
    // which needs more room than a form column gives it.
    return (
      <div className="flex flex-1 flex-col">
        <div className="mx-auto flex w-full max-w-[960px] flex-col gap-7 px-4 pt-6 pb-16 sm:px-8 sm:pt-7">
          <SettingsPage
            page={page}
            workspace={active ?? null}
            storage={storage}
            projects={projects.map((p) => ({ id: p.id, name: p.name }))}
          />
        </div>
      </div>
    );
  }

  if (page === "users") {
    // A table of every account: as wide as Members & roles.
    return (
      <PageContainer width="wide">
        <SettingsPage page={page} workspace={active ?? null} storage={storage} projects={[]} />
      </PageContainer>
    );
  }

  return (
    // Bounded so the forms inside do not stretch to the width of a large
    // monitor -- a label and a field a metre apart is not a form.
    <PageContainer width="prose">
      <SettingsPage
        page={page}
        workspace={active ?? null}
        storage={storage}
        projects={projects.map((p) => ({ id: p.id, name: p.name }))}
      />
    </PageContainer>
  );
}
