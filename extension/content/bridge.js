// Isolated-world content script: validates what hook.js observed, reads the
// page's <video> elements and literal player settings, reports to background.
(() => {
  "use strict";
  if (globalThis.__shiliuBridge) return;
  globalThis.__shiliuBridge = true;

  const CHANNEL = "shiliu-ext-v1";
  const HLS = globalThis.ShiliuHLS;
  const Extract = globalThis.ShiliuExtract;
  const isTop = window === window.top;
  const httpUrl = (value) => typeof value === "string" && /^https?:\/\//i.test(value) && value.length < 8192;

  let pending = [];
  let timer = null;
  let lastVideos = "";

  function send(message) {
    try {
      chrome.runtime.sendMessage({...message, frame: location.href, isTop}).catch(() => {});
    } catch { /* extension reloaded; this page keeps its old script */ }
  }

  function queue(item) {
    if (!httpUrl(item.url)) return;
    pending.push(item);
    if (!timer) timer = setTimeout(flush, 300);
  }

  function flush() {
    timer = null;
    if (!pending.length) return;
    const items = pending.slice(0, 100);
    pending = [];
    send({type: "candidates", items, title: isTop ? document.title : undefined});
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL || typeof data.url !== "string") return;
    if (data.kind === "manifest" && typeof data.text === "string") {
      const manifest = HLS.hlsMetadata(data.text, data.url);
      if (manifest.valid) queue({url: data.url, kind: "hls", source: "network", manifest});
    } else if (data.kind === "dash") {
      queue({url: data.url, kind: "dash", source: "network", ...mpdSummary(data.text, data.url)});
    } else if (data.kind === "json" && typeof data.text === "string") {
      for (const item of Extract.mediaFromJson(data.text, data.url)) queue(item);
    }
  });

  // Versions of an MPD for the quality menu; any parse problem just means no menu.
  function mpdSummary(text, url) {
    if (typeof text !== "string" || !text || !globalThis.ShiliuDASH) return {};
    try {
      const mpd = globalThis.ShiliuDASH.parseMPD(text, url);
      const options = globalThis.ShiliuDASH.qualityOptions(mpd);
      return {
        manifest: {valid: true, vod: !mpd.live, master: false, duration: mpd.duration || 0, children: []},
        variants: options.variants, audioOnly: options.audio,
      };
    } catch {
      return {};
    }
  }

  // browser.py collected the same fields through Playwright.
  function scanVideos() {
    const items = [...document.querySelectorAll("video,audio")].map(globalThis.ShiliuVideo.describeVideo);
    const signature = JSON.stringify(items);
    if (signature === lastVideos) return;
    lastVideos = signature;
    send({type: "videos", videos: items.slice(0, 20), title: isTop ? document.title : undefined});
    for (const item of items) {
      if (/^https?:/i.test(item.src)) queue({url: item.src, kind: /\.m3u8/i.test(item.src) ? "hls" : "file", source: "video"});
    }
  }

  function scanConfig() {
    try {
      const html = document.documentElement ? document.documentElement.outerHTML : "";
      if (!html || html.length > 3 * 1024 * 1024) return;
      for (const url of HLS.playerCandidates(html, location.href).slice(0, 5)) {
        queue({url, kind: "hls", source: "config"});
      }
      const playinfo = Extract.playinfoFromHtml(html);
      if (playinfo) for (const item of Extract.mediaFromJson(playinfo, location.href)) queue(item);
    } catch { /* ignore malformed pages */ }
  }

  document.addEventListener("loadedmetadata", scanVideos, true);
  document.addEventListener("play", scanVideos, true);
  const start = () => {
    scanConfig();
    scanVideos();
    setTimeout(scanConfig, 3000);
    setInterval(scanVideos, 2000);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, {once: true});
  else start();
})();
