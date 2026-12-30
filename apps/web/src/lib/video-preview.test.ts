import { describe, expect, it } from "vitest";
import { videoPreview } from "./video-preview";

describe("videoPreview", () => {
  it.each([
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=90", "YouTube", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=90", "wide"],
    ["https://music.youtube.com/watch?v=dQw4w9WgXcQ", "YouTube", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ", "wide"],
    ["https://youtube.com/shorts/dQw4w9WgXcQ", "YouTube", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ", "tall"],
    ["https://www.tiktok.com/@scout2015/video/6718335390845095173?lang=en", "TikTok", "https://www.tiktok.com/player/v1/6718335390845095173", "tall"],
    ["https://www.instagram.com/reels/Cabc-_1/?igsh=x", "Instagram", "https://www.instagram.com/reel/Cabc-_1/embed/", "post"],
    ["https://instagram.com/nasa/p/Cabc123/", "Instagram", "https://www.instagram.com/p/Cabc123/embed/", "post"],
    [
      "https://m.facebook.com/watch/?v=10153231379946729&ref=share",
      "Facebook",
      `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent("https://www.facebook.com/watch/?v=10153231379946729")}&show_text=false`,
      "wide",
    ],
    [
      "https://www.facebook.com/facebook/videos/10153231379946729/",
      "Facebook",
      `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent("https://www.facebook.com/facebook/videos/10153231379946729/")}&show_text=false`,
      "wide",
    ],
  ])("plays %s", (url, site, src, shape) => {
    expect(videoPreview(url)).toMatchObject({ site, src, shape });
  });

  it.each([
    ["https://vm.tiktok.com/ZMabc/", "TikTok"],
    ["https://www.tiktok.com/t/ZTabc/", "TikTok"],
    ["https://fb.watch/abc/", "Facebook"],
    ["https://www.facebook.com/share/v/1abc/", "Facebook"],
    ["https://www.instagram.com/share/reel/abc", "Instagram"],
  ])("knows the share link %s, with no player", (url, site) => {
    expect(videoPreview(url)).toMatchObject({ site, src: null });
  });

  it.each([
    "https://www.youtube.com/@channel",
    "https://www.tiktok.com/@scout2015",
    "https://www.instagram.com/nasa/",
    "https://www.facebook.com/nasa",
    "https://www.facebook.com/watch/",
    "https://nottiktok.com/@a/video/1",
    "https://tiktok.com.evil.example/@a/video/1",
    "javascript:alert(1)",
    "nope",
  ])("leaves %s an ordinary link", (url) => expect(videoPreview(url)).toBeNull());
});
