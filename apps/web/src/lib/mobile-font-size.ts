/**
 * The size the whole interface renders at on a phone, in CSS pixels.
 *
 * Every `rem` in the app follows the root font size, so one number scales
 * the interface. Phones get a smaller one than desktops by default (14px
 * against the browser's 16px), because the same text takes more of a narrow
 * screen. It is a per-browser preference like the editor's font size; see
 * `font-size-preference.ts` for how it is kept and announced.
 *
 * What it comes to is the `--mobile-font-size` variable on <html>, which a
 * media query in `globals.css` turns into the root font size below
 * `MOBILE_MAX_WIDTH`. The stylesheet's own fallback is the default, so the
 * default needs no script; a chosen size is put on the page before the first
 * frame by `MOBILE_FONT_SIZE_SCRIPT`.
 */

import { fontSizePreference } from "./font-size-preference";

export const DEFAULT_MOBILE_FONT_SIZE = 14;
export const MIN_MOBILE_FONT_SIZE = 11;
export const MAX_MOBILE_FONT_SIZE = 18;

/** The widest viewport that counts as a phone: `md` is 768px, as in `hooks/use-mobile.ts`. */
export const MOBILE_MAX_WIDTH = 767;

export const MOBILE_FONT_SIZE = fontSizePreference({
  defaultSize: DEFAULT_MOBILE_FONT_SIZE,
  min: MIN_MOBILE_FONT_SIZE,
  max: MAX_MOBILE_FONT_SIZE,
  storageKey: "ucch:mobile-font-size",
  event: "ucch:mobile-font-size",
});

/** Puts a size on the live page. The default is taken off again, leaving the stylesheet's own. */
export function applyMobileFontSize(px: number, root?: HTMLElement): void {
  const element = root ?? globalThis.document?.documentElement;
  if (!element) return;
  if (px === DEFAULT_MOBILE_FONT_SIZE) element.style.removeProperty("--mobile-font-size");
  else element.style.setProperty("--mobile-font-size", `${px}px`);
}

/**
 * Paints the stored size onto <html> before the first frame. Only a whole
 * number of pixels within range is accepted, whatever the storage holds.
 */
export const MOBILE_FONT_SIZE_SCRIPT = `(function(){try{var n=Number(localStorage.getItem(${JSON.stringify(MOBILE_FONT_SIZE.storageKey)}));if(Number.isInteger(n)&&n>=${MIN_MOBILE_FONT_SIZE}&&n<=${MAX_MOBILE_FONT_SIZE}&&n!==${DEFAULT_MOBILE_FONT_SIZE})document.documentElement.style.setProperty("--mobile-font-size",n+"px")}catch(e){}})()`;
