import { describe, expect, it } from "vitest";
import { classifyFailure, isRetryableFailure, parseRetryAfter, type FailureCategory } from "./failure.js";

describe("classifyFailure", () => {
  const cases: [string, FailureCategory][] = [
    ['API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', "transient"],
    ["API Error: 500 Internal server error", "transient"],
    ["API Error: Connection error.", "transient"],
    ["Request timed out", "transient"],
    ["stream disconnected before completion: error sending request", "transient"],
    ["exceeded retry limit, last status: 429 Too Many Requests", "transient"],
    ["openrouter: 503 upstream", "transient"],
    ["fetch failed", "transient"],
    ["write CONNECTION_CLOSED localhost:5432", "transient"],
    ["You've hit your usage limit", "limit"],
    ["openrouter: 402 This request requires more credits", "limit"],
    ["Claude Code's sign-in has expired and could not be renewed.", "auth"],
    ["unexpected status 401 Unauthorized", "auth"],
    ["openrouter: 404 No endpoints found", "request"],
    ["API Error: 400 invalid_request_error", "request"],
    ["The session is too full for this message", "request"],
    ["claude exited with could not run claude on the server: link closed (1006)", "transient"],
    ["claude exited with signal SIGKILL", "crash"],
    ["codex exited with code 1", "crash"],
    ["omp exited on SIGSEGV", "crash"],
    ["claude exited with unknown option '--foo'", "request"],
    ["something odd happened after 503 files", "unknown"],
    ["", "unknown"],
  ];
  it.each(cases)("%s", (message, category) => expect(classifyFailure(message)).toBe(category));

  it("takes the provider's word for a limit, and a response's status over its text", () => {
    expect(classifyFailure("overloaded", { limit: true })).toBe("limit");
    expect(classifyFailure("nope", { status: 502 })).toBe("transient");
    expect(classifyFailure("timeout must be a number", { status: 400 })).toBe("request");
  });

  it("retries only outages and crashes", () => {
    expect((["transient", "crash", "limit", "auth", "request", "unknown"] as const).filter(isRetryableFailure)).toEqual(["transient", "crash"]);
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds and dates, and nothing else", () => {
    const now = Date.parse("2026-12-27T10:00:00Z");
    expect(parseRetryAfter("120", now)).toBe(120_000);
    expect(parseRetryAfter("Sun, 27 Dec 2026 10:01:00 GMT", now)).toBe(60_000);
    expect(parseRetryAfter("Sun, 27 Dec 2026 09:00:00 GMT", now)).toBeNull();
    expect(parseRetryAfter("soon", now)).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });
});
