/**
 * A link to one video on YouTube, TikTok, Instagram or Facebook, and the
 * player that shows it in a frame.
 *
 * Only a video's own link counts: a profile, a feed or a channel on the same
 * sites is an ordinary page. Pure, so every link form is tested.
 */
import { classifyEmbedUrl } from "./embed-url";

export type VideoSite = "YouTube" | "TikTok" | "Instagram" | "Facebook";

export interface VideoPreview {
  site: VideoSite;
  /**
   * The player's address. Null for a site's short share link (`vm.tiktok.com`,
   * `fb.watch`), which does not carry the video's id: only the site can open it.
   */
  src: string | null;
  /** A still of the video, where the site has one at a known address. */
  poster: string | null;
  /**
   * The shape of the player: a wide or tall video, or a `post`, a scrolling
   * page with the video in it.
   */
  shape: "wide" | "tall" | "post";
}

export function videoPreview(raw: string): VideoPreview | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^(?:www|m|web|mbasic|music)\./, "");
  const path = url.pathname;

  if (host === "youtu.be" || host === "youtube.com" || host === "youtube-nocookie.com") {
    const target = classifyEmbedUrl(`https://${host}${path}${url.search}`);
    if (target?.provider !== "youtube") return null;
    const id = new URL(target.src).pathname.split("/").pop()!;
    return {
      site: "YouTube",
      src: target.src,
      poster: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      shape: path.startsWith("/shorts/") ? "tall" : "wide",
    };
  }

  if (host === "tiktok.com") {
    const id = path.match(/^\/(?:@[^/]*\/video|embed(?:\/v2)?|player\/v1)\/(\d+)/)?.[1];
    if (id) return { site: "TikTok", src: `https://www.tiktok.com/player/v1/${id}`, poster: null, shape: "tall" };
    return /^\/t\/\w+/.test(path) ? shared("TikTok") : null;
  }
  if (host === "vm.tiktok.com" || host === "vt.tiktok.com") return path.length > 1 ? shared("TikTok") : null;

  if (host === "instagram.com") {
    if (/^\/share\/(?:reel\/|p\/)?[\w-]+/.test(path)) return shared("Instagram");
    const post = path.match(/^\/(?:[\w.]+\/)?(reels?|p|tv)\/([\w-]+)/);
    if (!post || post[2] === "audio") return null;
    const kind = post[1] === "reels" ? "reel" : post[1];
    return { site: "Instagram", src: `https://www.instagram.com/${kind}/${post[2]}/embed/`, poster: null, shape: "post" };
  }

  if (host === "facebook.com") {
    if (/^\/share\/[vr]\/\w+/.test(path)) return shared("Facebook");
    const reel = /^\/reel\/\d+/.test(path);
    const watch = /^\/(?:watch\/?|video\.php)$/.test(path) && /^\d+$/.test(url.searchParams.get("v") ?? "");
    if (!reel && !watch && !/^\/[^/]+\/videos\/(?:[^/]+\/)?\d+/.test(path)) return null;
    const page = `https://www.facebook.com${path}${watch ? `?v=${url.searchParams.get("v")}` : ""}`;
    return {
      site: "Facebook",
      src: `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(page)}&show_text=false`,
      poster: null,
      shape: reel ? "tall" : "wide",
    };
  }
  if (host === "fb.watch") return path.length > 1 ? shared("Facebook") : null;

  return null;
}

/** What to call it: an Instagram post may be a photo. */
export function videoTitle(video: VideoPreview): string {
  return `${video.site} ${video.src?.includes("instagram.com/p/") ? "post" : "video"}`;
}

function shared(site: VideoSite): VideoPreview {
  return { site, src: null, poster: null, shape: "tall" };
}
