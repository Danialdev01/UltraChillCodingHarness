"use client";

import { useSyncExternalStore } from "react";

const noSubscribe = () => () => {};

function isMac(): boolean {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

/**
 * Whether to label shortcuts for a Mac (⌥) rather than Alt. The server
 * renders the Mac labels, and the client corrects them.
 */
export function useIsMac(): boolean {
  return useSyncExternalStore(noSubscribe, isMac, () => true);
}
