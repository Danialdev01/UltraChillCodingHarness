import { expect, it } from "vitest";
import { isAmericanSpelling, rankSuggestions } from "./grammar-checker";

it("takes American spelling as right", () => {
  for (const [word, british] of [["color", "colour"], ["center", "centre"], ["gray", "grey"], ["behavior", "behaviour"], ["canceled", "cancelled"], ["analyze", "analyse"]] as const)
    expect(isAmericanSpelling(word, [british, "other"])).toBe(true);
  expect(isAmericanSpelling("recieve", ["receive"])).toBe(false);
});

it("puts the doubled letter first", () => {
  expect(rankSuggestions("buton", ["baton", "button", "bacon"])).toEqual(["button", "baton", "bacon"]);
});
