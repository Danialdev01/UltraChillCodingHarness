import { expect, it } from "vitest";
import { accountErrorPage, accountNavigation, accountPermission } from "./account.js";

const origin = "https://ucch.example.org";

it.each([
  [`${origin}/login`, "here"],
  ["https://github.com/login/oauth/authorize?client_id=x", "here"],
  ["https://github.com/session", "here"],
  ["https://github.com/someone/repo", "browser"],
  ["https://github.com.evil.example/login", "browser"],
  ["http://ucch.example.org/", "browser"],
  ["https://ucch.example.org@evil.example/", "nowhere"],
  ["file:///etc/passwd", "nowhere"],
  ["invalid", "nowhere"],
])("opens %s %s", (url, where) => {
  expect(accountNavigation(url, origin)).toBe(where);
});

it("grants the main server alone, and only what the app uses", () => {
  expect(accountPermission("notifications", `${origin}/x`, origin)).toBe(true);
  expect(accountPermission("notifications", "https://evil.example/", origin)).toBe(false);
  expect(accountPermission("geolocation", `${origin}/x`, origin)).toBe(false);
});

it("escapes the reason on the error page", () => {
  expect(decodeURIComponent(accountErrorPage(origin, "<script>"))).not.toContain("<script>");
});
