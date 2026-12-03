// Runs in the page's own JavaScript world at document_start.
// It only observes responses the page itself requested and forwards
// playlists / media-bearing JSON to the isolated bridge script.
(() => {
  "use strict";
  if (window.__shiliuHooked) return;
  try { Object.defineProperty(window, "__shiliuHooked", {value: true}); } catch { return; }

  const CHANNEL = "shiliu-ext-v1";
  const MAX_TEXT = 4 * 1024 * 1024;
  const JSON_HINT = /play_addr|video_info|\.m3u8|\.mp4|"playAddr"|\.m4s|"base_?[Uu]rl"|"durl"/;

  const post = (payload) => {
    try { window.postMessage({channel: CHANNEL, ...payload}, "*"); } catch { /* page navigated */ }
  };
  const isManifestUrl = (url) => /\.m3u8(?:[?#]|$)/i.test(url);
  const isDashUrl = (url) => /\.mpd(?:[?#]|$)/i.test(url);

  function inspect(url, type, length, readText) {
    if (!/^https?:/i.test(url)) return;
    type = String(type || "").toLowerCase();
    if (length && Number(length) > MAX_TEXT) return;
    if (isManifestUrl(url) || type.includes("mpegurl")) {
      readText().then((text) => {
        if (typeof text === "string" && text.length <= MAX_TEXT && text.trimStart().startsWith("#EXTM3U")) {
          post({kind: "manifest", url, text});
        }
      }, () => {});
    } else if (isDashUrl(url) || type.includes("dash+xml")) {
      readText().then((text) => {
        post({kind: "dash", url, text: typeof text === "string" && text.length <= MAX_TEXT ? text : ""});
      }, () => post({kind: "dash", url, text: ""}));
    } else if (type.includes("json") || type.startsWith("text/plain")) {
      readText().then((text) => {
        if (typeof text !== "string" || text.length > MAX_TEXT) return;
        // Some CDNs serve playlists as text/plain from URLs without .m3u8.
        if (text.trimStart().startsWith("#EXTM3U")) post({kind: "manifest", url, text});
        else if (JSON_HINT.test(text)) post({kind: "json", url, text});
      }, () => {});
    }
  }

  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    window.fetch = function (...args) {
      const pending = originalFetch.apply(this, args);
      pending.then((response) => {
        try {
          if (!response || response.type === "opaque") return;
          inspect(response.url, response.headers.get("content-type"),
            response.headers.get("content-length"), () => response.clone().text());
        } catch { /* observation must never break the page */ }
      }, () => {});
      return pending;
    };
  }

  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    try { this.__shiliuUrl = String(url); } catch { /* ignore */ }
    return open.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    try {
      this.addEventListener("load", () => {
        try {
          if (this.status < 200 || this.status >= 300) return;
          const url = this.responseURL || new URL(this.__shiliuUrl, location.href).href;
          const type = this.getResponseHeader("content-type");
          const length = this.getResponseHeader("content-length");
          let read = null;
          if (this.responseType === "" || this.responseType === "text") {
            read = () => Promise.resolve(this.responseText);
          } else if (this.responseType === "json") {
            read = () => Promise.resolve(JSON.stringify(this.response));
          } else if (this.responseType === "arraybuffer" && this.response) {
            read = () => Promise.resolve(new TextDecoder().decode(this.response));
          }
          if (read) inspect(url, type, length, read);
        } catch { /* ignore */ }
      });
    } catch { /* ignore */ }
    return send.apply(this, args);
  };
})();
