// Describe one <video> element: where it is, and which work it belongs to.
// Shared by bridge.js (reporting) and overlay.js (the per-video button).
(() => {
  "use strict";
  // X posters carry the media id: .../ext_tw_video_thumb/<id>/pu/img/... or amplify_video_thumb/<id>/...
  const X_POSTER = /\/(?:ext_tw_video_thumb|amplify_video_thumb)\/(\d+)\//;

  function postIdFor(element) {
    // X: the post's own timestamp link inside the enclosing <article>.
    const article = element.closest("article");
    if (article) {
      for (const time of article.querySelectorAll('a[href*="/status/"] time')) {
        const match = (time.closest("a").getAttribute("href") || "").match(/\/status\/(\d+)/);
        if (match) return match[1];
      }
    }
    // Douyin feed items mark their work id on a container.
    const holder = element.closest("[data-e2e-vid]");
    const vid = holder && holder.getAttribute("data-e2e-vid");
    return vid && /^\d+$/.test(vid) ? vid : null;
  }

  // YouTube: the watch URL of this particular video. On a watch/Shorts page the
  // main player is the page's video; elsewhere (feed hover previews) use the
  // nearest video link around the element.
  function youtubeUrlFor(element) {
    const {youtubeWatchUrl, onDomain} = globalThis.ShiliuExtract;
    const host = location.hostname.toLowerCase();
    if (!onDomain(host, "youtube.com") && !onDomain(host, "youtube-nocookie.com")) return null;
    const own = youtubeWatchUrl(location.href);
    if (own && element.closest("#movie_player, ytd-player, #shorts-player, ytd-reel-video-renderer")) return own;
    for (let node = element.parentElement, depth = 0; node && depth < 12; node = node.parentElement, depth++) {
      const link = node.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
      const url = link && youtubeWatchUrl(new URL(link.getAttribute("href"), location.href).href);
      if (url) return url;
    }
    return own;
  }

  function describeVideo(element) {
    const rect = element.getBoundingClientRect();
    const visible = element.tagName === "VIDEO" && getComputedStyle(element).visibility !== "hidden";
    const poster = element.getAttribute("poster") || "";
    return {
      src: element.currentSrc || element.src || "",
      tag: element.tagName.toLowerCase(),
      ready: element.readyState,
      duration: Number.isFinite(element.duration) ? element.duration : 0,
      area: visible ? Math.round(rect.width * rect.height) : 0,
      paused: element.paused,
      width: element.videoWidth || 0,
      height: element.videoHeight || 0,
      mediaId: (poster.match(X_POSTER) || [])[1] || null,
      postId: element.tagName === "VIDEO" ? postIdFor(element) : null,
      youtubeUrl: element.tagName === "VIDEO" ? youtubeUrlFor(element) : null,
    };
  }

  const isYouTubePage = () => /(^|\.)youtube(-nocookie)?\.com$/i.test(location.hostname);

  globalThis.ShiliuVideo = {describeVideo, isYouTubePage};
})();
