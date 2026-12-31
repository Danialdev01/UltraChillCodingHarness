import { describe, expect, it } from "vitest";

import { ADMIN_PAGES, SETTINGS_PAGES, WORKSPACE_SETTINGS_PAGES } from "./sections";
import { settingsEntries, settingsEntryHref, settingsGroups } from "./settings-index";

describe("settingsGroups", () => {
  it.each([
    ["account", SETTINGS_PAGES],
    ["admin", ADMIN_PAGES],
    ["workspace", WORKSPACE_SETTINGS_PAGES],
  ] as const)("lists every %s page once, and no page of the other tree", (scope, pages) => {
    const entries = settingsGroups(scope, { isServerAdmin: true, inApp: true }).flatMap((group) => group.entries);
    expect(entries.every((entry) => entry.scope === scope)).toBe(true);
    expect(entries.map((entry) => entry.id).sort()).toEqual(pages.map((page) => page.id).sort());
  });
});

describe("the Admin tree", () => {
  it("is its own tree, listed only to an admin of the application", () => {
    expect(settingsGroups("account", { isServerAdmin: true }).flatMap((g) => g.entries).some((e) => e.id === "users")).toBe(false);
    expect(settingsGroups("admin", { isServerAdmin: false })).toEqual([]);
    expect(settingsEntries({ isServerAdmin: false }).some((e) => e.scope === "admin")).toBe(false);
    const usage = settingsEntries({ isServerAdmin: true }).find((e) => e.id === "usage" && e.scope === "admin");
    expect(usage?.scope).toBe("admin");
    expect(settingsEntryHref(usage!, "")).toBe("/admin/usage");
  });

  it("leaves the person's own Usage page under Settings", () => {
    const mine = settingsEntries({ isServerAdmin: false }).find((e) => e.id === "usage");
    expect(mine?.scope).toBe("account");
    expect(settingsEntryHref(mine!, "")).toBe("/setting/usage");
  });

  it("holds the Resend key's page", () => {
    const api = settingsEntries({ isServerAdmin: true }).find((e) => e.id === "api");
    expect(api?.scope).toBe("admin");
  });
});
