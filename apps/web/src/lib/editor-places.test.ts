import { expect, it } from "vitest"

import { clampPlace, editorPlace, rememberPlace } from "./editor-places"

it("keeps each file's place, changing only what is given", () => {
  rememberPlace("a", { anchor: 5, head: 9 })
  rememberPlace("a", { top: 3 })
  expect(editorPlace("a")).toEqual({ anchor: 5, head: 9, top: 3, revealed: null })
  expect(editorPlace("b")).toBeUndefined()
  expect(editorPlace(undefined)).toBeUndefined()
})

it("stays inside a file that became shorter", () => {
  expect(clampPlace({ anchor: 50, head: 60, top: 40, revealed: 2 }, 10)).toEqual({ anchor: 10, head: 10, top: 10, revealed: 2 })
})
