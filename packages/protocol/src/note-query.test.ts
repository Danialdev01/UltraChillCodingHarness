import { describe, expect, it } from "vitest";
import { highlightTerms, isEmptyNoteQuery, parseNoteQuery } from "./note-query.js";

describe("parseNoteQuery", () => {
  it("splits words, phrases, exclusions and fields", () => {
    expect(parseNoteQuery('revenue "yearly target" -draft tag:#Finance path:Company/Finance title:Q3 #board')).toEqual({
      words: ["revenue"],
      phrases: ["yearly target"],
      exclude: ["draft"],
      tags: ["finance", "board"],
      paths: ["company/finance"],
      titleWords: ["q3"],
    });
  });

  it("splits punctuation out of bare words", () => {
    expect(parseNoteQuery("q3-targets, 2026").words).toEqual(["q3", "targets", "2026"]);
  });

  it("tolerates an unclosed quote and empty fields", () => {
    const q = parseNoteQuery('"half typed tag: -');
    expect(q.phrases).toEqual(["half typed tag: -"]);
    expect(isEmptyNoteQuery(parseNoteQuery("tag: path:"))).toBe(true);
  });

  it("highlights words, phrases and title words", () => {
    expect(highlightTerms(parseNoteQuery('a "b c" title:d -e'))).toEqual(["b c", "a", "d"]);
  });
});
