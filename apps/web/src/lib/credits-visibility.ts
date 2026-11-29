/**
 * Whether the session card hides an OpenRouter or AnonRouter key's credits
 * until asked: the balance is money, and a screen being shared or watched
 * over a shoulder should not show it unless the person chooses to.
 *
 * Shown by default. A per-browser preference, like the chat view mode:
 * kept in `localStorage`, announced on the document when it changes, every
 * access guarded. The eye beside the figure still shows or hides it either
 * way; this only decides how it starts.
 */

import * as React from "react";

export const CREDITS_HIDDEN_STORAGE_KEY = "ucch:credits-auto-hidden";
const EVENT = "ucch:credits-auto-hidden";

export function readCreditsAutoHidden(): boolean {
  try {
    return globalThis.localStorage?.getItem(CREDITS_HIDDEN_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeCreditsAutoHidden(hidden: boolean): void {
  try {
    globalThis.localStorage?.setItem(CREDITS_HIDDEN_STORAGE_KEY, hidden ? "1" : "0");
  } catch {
    /* not remembered, still applied in this tab */
  }
  globalThis.document?.dispatchEvent(new CustomEvent(EVENT, { detail: hidden }));
}

export function watchCreditsAutoHidden(listener: (hidden: boolean) => void): () => void {
  const doc = globalThis.document;
  if (!doc) return () => {};
  function onLocal(event: Event) {
    const value = (event as CustomEvent<unknown>).detail;
    if (typeof value === "boolean") listener(value);
  }
  function onStorage(event: StorageEvent) {
    if (event.key === CREDITS_HIDDEN_STORAGE_KEY) listener(event.newValue === "1");
  }
  doc.addEventListener(EVENT, onLocal);
  globalThis.addEventListener?.("storage", onStorage);
  return () => {
    doc.removeEventListener(EVENT, onLocal);
    globalThis.removeEventListener?.("storage", onStorage);
  };
}

/** The preference, or null until read (so a hidden figure never flashes into view). */
export function useCreditsAutoHidden(): boolean | null {
  const [hidden, setHidden] = React.useState<boolean | null>(null);
  React.useEffect(() => {
    setHidden(readCreditsAutoHidden());
    return watchCreditsAutoHidden(setHidden);
  }, []);
  return hidden;
}

/** "$42.50", or "$0.0042" for sums under a cent, which "$0.00" would hide. */
export function formatCredits(usd: number): string {
  if (usd > 0 && usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
