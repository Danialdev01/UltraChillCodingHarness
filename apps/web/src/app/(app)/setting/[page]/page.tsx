import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";

import { PageContainer } from "@/components/layout/page-container";
import { SettingsPage } from "@/components/settings-page";
import { adminPageHref, isAdminPageId, isSettingsPageId, settingsPageHref } from "@/lib/sections";
import { listProjects, listWorkspaces, pickActiveWorkspace } from "@/lib/session";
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
  // Usage, Users, Servers, Integrations and API keys moved to Admin, a
  // tree of its own; old links follow them (Admin refuses non-admins).
  if (isAdminPageId(page)) redirect(adminPageHref(page));
  if (!isSettingsPageId(page)) notFound();

  // Outside any workspace's address, so the projects (a sign-in terminal
  // publishes on one) are the last open workspace's.
  const workspaces = await listWorkspaces();
  const jar = await cookies();
  const requested = jar.get(WORKSPACE_COOKIE_NAME)?.value;
  const active = pickActiveWorkspace(workspaces, requested);
  const projects = active ? await listProjects(active.id) : [];

  if (page === "ai-provider" || page === "git-provider") {
    // Their own frame: the providers card lays a list beside a detail panel,
    // which needs more room than a form column gives it.
    return (
      <div className="flex flex-1 flex-col">
        <div className="mx-auto flex w-full max-w-[960px] flex-col gap-7 px-4 pt-6 pb-16 sm:px-8 sm:pt-7">
          <SettingsPage page={page} projects={projects.map((p) => ({ id: p.id, name: p.name }))} />
        </div>
      </div>
    );
  }

  return (
    // Bounded so the forms inside do not stretch to the width of a large
    // monitor -- a label and a field a metre apart is not a form.
    <PageContainer width="prose">
      <SettingsPage page={page} projects={projects.map((p) => ({ id: p.id, name: p.name }))} />
    </PageContainer>
  );
}
