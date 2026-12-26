/** Links to one video on a platform `video_read` can open. No network, no Node: shared by the server and the tools. */

export type VideoPlatform = "youtube" | "tiktok" | "instagram" | "facebook";

export interface VideoLink {
  platform: VideoPlatform;
  url: string;
}

const SITES: { platform: VideoPlatform; host: RegExp; video(url: URL): boolean }[] = [
  { platform: "youtube", host: /^youtu\.be$/, video: (u) => u.pathname.length > 1 },
  {
    platform: "youtube",
    host: /^(?:(?:www|m|music)\.)?youtube(?:-nocookie)?\.com$/,
    video: (u) => (u.pathname === "/watch" && u.searchParams.has("v")) || /^\/(?:shorts|live|embed|v)\/[\w-]+/.test(u.pathname),
  },
  { platform: "tiktok", host: /^(?:vm|vt)\.tiktok\.com$/, video: (u) => u.pathname.length > 1 },
  { platform: "tiktok", host: /^(?:(?:www|m)\.)?tiktok\.com$/, video: (u) => /^\/(?:@[^/]*\/video\/\d+|t\/\w+|embed\/)/.test(u.pathname) },
  { platform: "instagram", host: /^(?:www\.)?instagram\.com$/, video: (u) => /^\/(?:[\w.]+\/)?(?:reels?|p|tv)\/[\w-]+/.test(u.pathname) || /^\/share\/(?:reel\/|p\/)?[\w-]+/.test(u.pathname) },
  { platform: "facebook", host: /^fb\.watch$/, video: (u) => u.pathname.length > 1 },
  {
    platform: "facebook",
    host: /^(?:(?:www|m|web|mbasic)\.)?facebook\.com$/,
    video: (u) =>
      (/^\/(?:watch\/?|video\.php)$/.test(u.pathname) && u.searchParams.has("v")) ||
      /^\/(?:reel\/\d+|share\/[vr]\/\w+)/.test(u.pathname) ||
      /^\/[^/]+\/videos\//.test(u.pathname),
  },
];

/** The video a link points at, or null for any other page, a profile or feed on the same sites included. */
export function videoLink(raw: string): VideoLink | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  const site = SITES.find((s) => s.host.test(host) && s.video(url));
  return site ? { platform: site.platform, url: url.href } : null;
}
