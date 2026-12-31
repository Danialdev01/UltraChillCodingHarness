/**
 * The part of the main window that the shell draws "This device" in. The
 * cloud page says where its Settings page has room; that page is a remote
 * site, so the shell decides what it accepts: never a sliver, which could
 * trick someone into pressing a button they cannot read, and never outside
 * the window.
 */

export const DEVICE_PATH = "/setting/this-device";
const MIN_WIDTH = 360;
const MIN_HEIGHT = 240;

export interface Area {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function areaFor(value: unknown, zoom: number, window: { width: number; height: number }): Area | null {
  const v = (value ?? {}) as Record<string, unknown>;
  const [x, y, width, height] = [v.x, v.y, v.width, v.height].map((n) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * zoom) : NaN)) as [number, number, number, number];
  if ([x, y, width, height].some(Number.isNaN)) return null;
  const left = Math.max(0, x);
  const top = Math.max(0, y);
  const area = { x: left, y: top, width: Math.min(x + width, window.width) - left, height: Math.min(y + height, window.height) - top };
  return area.width >= MIN_WIDTH && area.height >= MIN_HEIGHT ? area : null;
}

export const isDevicePage = (url: string, origin: string) => {
  const at = URL.parse(url);
  return at?.origin === origin && at.pathname.replace(/\/$/, "") === DEVICE_PATH;
};
