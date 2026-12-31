import { notFound, redirect } from "next/navigation";

import { PageContainer } from "@/components/layout/page-container";
import { SettingsPage } from "@/components/settings-page";
import { adminPageHref, isAdminPageId, isSettingsPageId, settingsPageHref } from "@/lib/sections";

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
  // Theme was renamed Appearance (it holds fonts and the glass too now).
  if (page === "theme") redirect(settingsPageHref("appearance"));
  // AI and Git Provider were tabs of one Providers page; old links follow them.
  if (page === "providers") {
    redirect(settingsPageHref((await searchParams).type === "git" ? "git-provider" : "ai-provider"));
  }
  // Users, Servers, Integrations and API keys moved to Admin, a tree of its
  // own; old links follow them (Admin refuses non-admins). Usage is in both:
  // here the person's own, under Admin the server's.
  if (isAdminPageId(page) && !isSettingsPageId(page)) redirect(adminPageHref(page));
  if (!isSettingsPageId(page)) notFound();

  if (page === "usage") {
    return (
      <PageContainer width="wide">
        <SettingsPage page={page} />
      </PageContainer>
    );
  }

  // The app draws on all of it.
  if (page === "this-device") return <SettingsPage page={page} />;

  if (page === "ai-provider" || page === "git-provider" || page === "skills") {
    // Their own frame: the providers card lays a list beside a detail panel,
    // which needs more room than a form column gives it.
    return (
      <div className="flex flex-1 flex-col">
        <div className="mx-auto flex w-full max-w-[960px] flex-col gap-7 px-4 pt-6 pb-16 sm:px-8 sm:pt-7">
          <SettingsPage page={page} />
        </div>
      </div>
    );
  }

  return (
    // Bounded so the forms inside do not stretch to the width of a large
    // monitor -- a label and a field a metre apart is not a form.
    <PageContainer width="prose">
      <SettingsPage page={page} />
    </PageContainer>
  );
}
