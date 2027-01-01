"use client"

import * as React from "react"

/** Whether the tables column is open: one choice for every database page, kept in this browser. */
const KEY = "ucch:db-tables-column"
const listeners = new Set<() => void>()
/** What storage refused to keep, for as long as the page is open. */
let memory: boolean | null = null

function read(): boolean {
  if (memory !== null) return memory
  try {
    return localStorage.getItem(KEY) !== "closed"
  } catch {
    return true
  }
}

function write(open: boolean) {
  memory = open
  try {
    localStorage.setItem(KEY, open ? "open" : "closed")
  } catch {
    /* private mode: remembered until the page closes */
  }
  for (const listener of listeners) listener()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useTablesColumn(): [boolean, (open: boolean) => void] {
  return [React.useSyncExternalStore(subscribe, read, () => true), write]
}
