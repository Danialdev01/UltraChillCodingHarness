import { describe, expect, it } from "vitest";

import { SETTINGS_PAGES, WORKSPACE_SETTINGS_PAGES } from "./sections";
import { isAdminSettingsPage, settingsEntries, settingsGroups } from "./settings-index";

describe("settingsGroups", () => {
  it.each([
    ["account", SETTINGS_PAGES],
    ["workspace", WORKSPACE_SETTINGS_PAGES],
  ] as const)("lists every %s page once, and no page of the other tree", (scope, pages) => {
    const entries = settingsGroups(scope, { isServerAdmin: true }).flatMap((group) => group.entries);
    expect(entries.every((entry) => entry.scope === scope)).toBe(true);
    expect(entries.map((entry) => entry.id).sort()).toEqual(pages.map((page) => page.id).sort());
  });
});

describe("the Admin group", () => {
  it("holds Usage, and is listed only to an admin of the application", () => {
    expect(isAdminSettingsPage("usage")).toBe(true);
    expect(isAdminSettingsPage("account")).toBe(false);
    const labels = (isServerAdmin: boolean) => settingsGroups("account", { isServerAdmin }).map((g) => g.label);
    expect(labels(true)).toContain("Admin");
    expect(labels(false)).not.toContain("Admin");
    expect(settingsEntries({ isServerAdmin: false }).some((e) => e.id === "usage")).toBe(false);
    expect(settingsEntries({ isServerAdmin: true }).some((e) => e.id === "usage")).toBe(true);
  });
});
