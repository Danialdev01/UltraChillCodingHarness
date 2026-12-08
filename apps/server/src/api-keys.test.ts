import { describe, expect, it } from "vitest";
import { API_KEY_PREFIX, apiKeyRefusal, bearerApiKey, isApiKeyToken } from "./api-keys.js";

const token = `${API_KEY_PREFIX}${"a".repeat(43)}`;

describe("bearerApiKey", () => {
  it("takes a ucch_pat_ token from a Bearer header", () => {
    expect(bearerApiKey(`Bearer ${token}`)).toBe(token);
    expect(bearerApiKey(`bearer   ${token}`)).toBe(token);
  });
  it("ignores other schemes and other tokens", () => {
    expect(bearerApiKey(undefined)).toBeUndefined();
    expect(bearerApiKey(`Basic ${token}`)).toBeUndefined();
    expect(bearerApiKey("Bearer sk-something-else-entirely-long")).toBeUndefined();
    expect(bearerApiKey(`Bearer ${API_KEY_PREFIX}short`)).toBeUndefined();
  });
  it("knows its own tokens", () => {
    expect(isApiKeyToken(token)).toBe(true);
    expect(isApiKeyToken("session-cookie-value")).toBe(false);
  });
});

describe("apiKeyRefusal", () => {
  it("lets a write key CRUD ordinary routes", () => {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      expect(apiKeyRefusal(method, "/api/projects/abc/tasks", "write")).toBeNull();
    }
  });
  it("keeps a read key to reads", () => {
    expect(apiKeyRefusal("GET", "/api/workspaces?x=1", "read")).toBeNull();
    expect(apiKeyRefusal("POST", "/api/workspaces", "read")).toMatch(/read-only/);
    expect(apiKeyRefusal("DELETE", "/api/projects/abc", "read")).toMatch(/read-only/);
  });
  it("refuses account, auth, admin and key management to every key", () => {
    for (const url of ["/api/auth/logout", "/api/account/password", "/api/account/keys", "/api/admin/users", "/api/api-keys", "/api/api-keys/123", "/api/pair/x"]) {
      expect(apiKeyRefusal("GET", url, "write")).toMatch(/cannot manage/);
    }
    expect(apiKeyRefusal("GET", "/api/api-keysfoo", "write")).toMatch(/cannot manage/);
  });
});
