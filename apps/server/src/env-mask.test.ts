import { describe, expect, it } from "vitest";
import { EnvMasker } from "./env-mask.js";

const VALUE = 'sk_live/9+aZ "q" & Kx77';
const masker = new EnvMasker([{ name: "API_KEY", value: VALUE }]);

describe("taking values back out of output", () => {
  it("finds a value in every common encoding", () => {
    const bytes = Buffer.from(VALUE);
    for (const form of [
      VALUE,
      JSON.stringify({ k: VALUE }),
      encodeURIComponent(VALUE),
      new URLSearchParams({ k: VALUE }).toString().replace("k=", "k="),
      bytes.toString("hex"),
      bytes.toString("hex").toUpperCase(),
      bytes.toString("base64"),
      bytes.toString("base64url"),
    ]) {
      const masked = masker.mask(`before ${form} after`);
      expect(masked, form).toContain("@{ENV-API_KEY}");
      expect(masked, form).not.toContain("live");
    }
  });

  it("finds a value whose punctuation another program escaped", () => {
    const value = "p&ss'w<rd!(9)é";
    const mask = new EnvMasker([{ name: "PW", value }]);
    for (const form of [
      new URL(`https://a.example/?k=${encodeURIComponent(value)}`).search.slice(3),
      new URLSearchParams({ k: value }).toString().slice(2),
      "p\\u0026ss'w\\u003crd!(9)é",
      "p&ss'w<rd!(9)\\u00e9",
      "p%26ss%27w%3Crd%21%289%29%C3%A9",
      "p&amp;ss&#39;w&lt;rd!(9)é",
      "p&amp;ss&#x27;w&lt;rd!(9)é",
    ]) expect(mask.mask(form), form).toBe("@{ENV-PW}");
  });

  it("finds it inside a longer base64 text, wherever it starts", () => {
    for (const before of ["", "u", "us", "use", "user:"]) {
      expect(masker.mask(Buffer.from(`${before}${VALUE}:tail`).toString("base64")), before).toContain("@{ENV-API_KEY}");
    }
  });

  it("hides a key file printed a line at a time", () => {
    const pem = `-----BEGIN KEY-----\n${"A1b2".repeat(16)}\n-----END KEY-----\n`;
    expect(new EnvMasker([{ name: "PEM", value: pem }]).mask(`line: ${"A1b2".repeat(16)}`)).toBe("line: @{ENV-PEM}");
  });

  it("drops the start of a value left where the output was cut", () => {
    expect(masker.mask(`out ${VALUE.slice(0, 12)}`, true)).toBe("out ");
    expect(masker.mask("out plain", true)).toBe("out plain");
  });

  it("says when a value is too short to hide", () => {
    const short = new EnvMasker([{ name: "PIN", value: "1234" }]);
    expect(short.short).toEqual(["PIN"]);
    expect(short.mask("1234")).toBe("1234");
  });

  it("hides the longer of two values that share a start", () => {
    const both = new EnvMasker([{ name: "A", value: "abcdefgh" }, { name: "B", value: "abcdefgh-ijkl" }]);
    expect(both.mask("abcdefgh-ijkl abcdefgh")).toBe("@{ENV-B} @{ENV-A}");
  });
});
