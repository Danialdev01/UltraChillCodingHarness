import { expect, it } from "vitest";
import { areaFor, isDevicePage } from "./device-area.js";

const window = { width: 1400, height: 900 };

it("draws This device where the page has room, at its zoom and inside the window", () => {
  expect(areaFor({ x: 300, y: 60, width: 1000, height: 800 }, 1, window)).toEqual({ x: 300, y: 60, width: 1000, height: 800 });
  expect(areaFor({ x: 200, y: 40, width: 800, height: 700 }, 1.25, window)).toEqual({ x: 250, y: 50, width: 1000, height: 850 });
  expect(areaFor({ x: -50, y: 60, width: 9000, height: 9000 }, 1, window)).toEqual({ x: 0, y: 60, width: 1400, height: 840 });
});

it("draws nothing in a sliver, outside the window, or for nonsense", () => {
  for (const bad of [null, {}, { x: 0, y: 0, width: 200, height: 800 }, { x: 0, y: 0, width: 800, height: 20 }, { x: 1300, y: 0, width: 800, height: 800 }, { x: 0, y: "0", width: 800, height: 800 }, { x: 0, y: 0, width: Infinity, height: 800 }]) {
    expect(areaFor(bad, 1, window)).toBeNull();
  }
});

it("knows its own page on the lead server alone", () => {
  expect(isDevicePage("https://lead.test/setting/this-device?x=1", "https://lead.test")).toBe(true);
  expect(isDevicePage("https://lead.test/setting/account", "https://lead.test")).toBe(false);
  expect(isDevicePage("https://other.test/setting/this-device", "https://lead.test")).toBe(false);
  expect(isDevicePage("", "https://lead.test")).toBe(false);
});
