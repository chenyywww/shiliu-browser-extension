// Site knowledge without yt-dlp: read the media addresses the site's own
// API responses already contain, and identify which work the page shows.
(() => {
  "use strict";

  const httpUrl = (value) => typeof value === "string" && /^https?:\/\//i.test(value);

  function host(url) {
    try { return new URL(url).hostname.toLowerCase().replace(/\.$/, ""); } catch { return ""; }
  }
  const onDomain = (hostname, domain) => hostname === domain || hostname.endsWith("." + domain);

  // Same normalisation as site_handlers/douyin.py, x.py, youtube.py.
  function pageIdentity(pageUrl) {
    let parsed;
    try { parsed = new URL(pageUrl); } catch { return null; }
    const hostname = parsed.hostname.toLowerCase();
    if (onDomain(hostname, "douyin.com") || onDomain(hostname, "iesdouyin.com")) {
      const match = parsed.pathname.match(/^\/(?:share\/)?video\/(\d+)\/?$/);
      const modal = parsed.searchParams.get("modal_id");
      const id = match ? match[1] : (modal && /^\d+$/.test(modal) ? modal : null);
      return {site: "douyin", id};
    }
    if (onDomain(hostname, "x.com") || onDomain(hostname, "twitter.com")) {
      const match = parsed.pathname.match(/\/status\/(\d+)/);
      return {site: "x", id: match ? match[1] : null};
    }
    if (onDomain(hostname, "youtube.com") || onDomain(hostname, "youtu.be")) {
      return {site: "youtube", id: null};
    }
    if (onDomain(hostname, "bilibili.com")) {
      return {site: "bilibili", id: bilibiliId(pageUrl)};
    }
    return {site: "generic", id: null};
  }

  // BV/av id from a video page URL or a playurl API request (?bvid=...).
  function bilibiliId(url) {
    let parsed;
    try { parsed = new URL(url); } catch { return null; }
    const query = parsed.searchParams.get("bvid");
    if (query && /^BV[0-9A-Za-z]{10}$/.test(query)) return query;
    const match = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]{10}|av\d+)/i);
    return match ? match[1] : null;
  }

  // B站 playurl data (yt-dlp bilibili.py::extract_formats): dash.video / dash.audio
  // entries each name one .m4s file. Highest quality id, H.264 first for the
  // widest player support, then bandwidth; the best ordinary audio track.
  const biliUrl = (entry) => [entry?.baseUrl, entry?.base_url, entry?.url].find(httpUrl) || null;
  // The same file on other servers; used when the main address refuses.
  const biliBackups = (entry) => [...(Array.isArray(entry?.backupUrl) ? entry.backupUrl : []),
    ...(Array.isArray(entry?.backup_url) ? entry.backup_url : [])].filter(httpUrl).filter((url) => url !== biliUrl(entry)).slice(0, 3);
  const codecRank = (codecs) => (/^avc1/i.test(codecs || "") ? 0 : /^(hev1|hvc1)/i.test(codecs || "") ? 1 : 2);

  // B站 quality ids (accept_quality); the label a viewer sees on the site.
  const BILI_QUALITY = {127: "8K", 126: "杜比视界", 125: "HDR", 120: "4K", 116: "1080P 60帧", 112: "1080P 高码率",
    80: "1080P", 74: "720P 60帧", 64: "720P", 32: "480P", 16: "360P", 6: "240P"};

  function bilibiliMedia(info, responseUrl) {
    const dash = info.dash;
    const duration = Number(dash?.duration) || Number(info.timelength) / 1000 || 0;
    const videoId = bilibiliId(responseUrl);
    const manifest = {valid: true, vod: true, master: false, duration, children: []};
    if (dash && Array.isArray(dash.video)) {
      const video = dash.video.filter((entry) => biliUrl(entry)).sort((a, b) =>
        ((Number(b.id) || 0) - (Number(a.id) || 0)) || (codecRank(a.codecs) - codecRank(b.codecs)) ||
        ((Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0)))[0];
      const audio = (Array.isArray(dash.audio) ? dash.audio : []).filter((entry) => biliUrl(entry))
        .sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0))[0];
      if (!video) return [];
      const height = Number(video.height) || 0;
      // One entry per quality id: its best codec, in the same order as the choice above.
      const variants = [];
      for (const entry of dash.video.filter((e) => biliUrl(e)).sort((a, b) =>
        ((Number(b.id) || 0) - (Number(a.id) || 0)) || (codecRank(a.codecs) - codecRank(b.codecs)) ||
        ((Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0)))) {
        const key = String(entry.id);
        if (variants.some((v) => v.key === key)) continue;
        const h = Number(entry.height) || 0;
        variants.push({key, label: BILI_QUALITY[entry.id] || (h ? `${h}P` : key), height: h,
          bitrate: Number(entry.bandwidth) || 0, url: biliUrl(entry), backupUrls: biliBackups(entry)});
      }
      return [{url: biliUrl(video), audioUrl: audio ? biliUrl(audio) : null, kind: audio ? "split" : "file",
        backupUrls: biliBackups(video), audioBackupUrls: audio ? biliBackups(audio) : [],
        source: "json", videoId, title: "", duration, manifest, quality: height ? `${height}p` : "",
        variants, audioOnly: Boolean(audio)}];
    }
    // Older single-file delivery.
    if (Array.isArray(info.durl) && info.durl.length === 1 && httpUrl(info.durl[0]?.url)) {
      return [{url: info.durl[0].url, kind: "file", source: "json", videoId, title: "", duration}];
    }
    return [];
  }

  // window.__playinfo__ = {...} embedded in the page (server-rendered B站 pages).
  function playinfoFromHtml(html) {
    const marker = html.search(/window\.__playinfo__\s*=/);
    if (marker < 0) return null;
    const start = html.indexOf("{", marker);
    if (start < 0) return null;
    let depth = 0;
    let quote = null;
    for (let i = start; i < html.length && i - start < 4 * 1024 * 1024; i++) {
      const c = html[i];
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = null;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) return html.slice(start, i + 1);
    }
    return null;
  }

  // site_handlers/youtube.py::video_url — the canonical watch URL, or null.
  function youtubeWatchUrl(url) {
    let parsed;
    try { parsed = new URL(url); } catch { return null; }
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
    const parts = parsed.pathname.split("/").filter(Boolean);
    let id = null;
    if (onDomain(hostname, "youtu.be")) id = parts[0] || null;
    else if (onDomain(hostname, "youtube.com") || onDomain(hostname, "youtube-nocookie.com")) {
      if (parsed.pathname.replace(/\/+$/, "") === "/watch") id = parsed.searchParams.get("v");
      else if (parts.length >= 2 && ["shorts", "live", "embed"].includes(parts[0])) id = parts[1];
    }
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? "https://www.youtube.com/watch?v=" + id : null;
  }

  // browser.py::media_matches_video_id
  function mediaMatchesId(url, id) {
    if (!id) return false;
    try {
      const query = new URL(url).searchParams;
      return ["__vid", "aweme_id", "item_id", "video_id"].some((key) => query.getAll(key).includes(id));
    } catch { return false; }
  }

  function walk(node, visit, depth = 0, context = {}) {
    if (!node || typeof node !== "object" || depth > 40) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, visit, depth + 1, context);
      return;
    }
    const next = visit(node, context) || context;
    for (const value of Object.values(node)) {
      if (value && typeof value === "object") walk(value, visit, depth + 1, next);
    }
  }

  function douyinVariants(video) {
    const seen = new Map();
    for (const rate of Array.isArray(video.bit_rate) ? video.bit_rate : []) {
      const url = (rate?.play_addr?.url_list || []).find(httpUrl);
      if (!url) continue;
      const height = Number(rate.play_addr?.height) || 0;
      const width = Number(rate.play_addr?.width) || 0;
      const short = Math.min(width || height, height || width);
      const label = short ? `${short}p` : (rate.gear_name || "默认");
      const entry = {key: url, label, height: short, bitrate: Number(rate.bit_rate) || 0, url, h265: Boolean(rate.is_h265)};
      const old = seen.get(label);
      if (!old || (old.h265 && !entry.h265) || (old.h265 === entry.h265 && entry.bitrate > old.bitrate)) seen.set(label, entry);
    }
    return [...seen.values()].sort((a, b) => (b.height - a.height) || (b.bitrate - a.bitrate))
      .map(({h265, ...rest}) => (h265 ? {...rest, label: rest.label + " H.265"} : rest));
  }

  function bestDouyinUrl(video) {
    const options = [];
    for (const rate of Array.isArray(video.bit_rate) ? video.bit_rate : []) {
      const list = rate?.play_addr?.url_list;
      if (Array.isArray(list) && list.some(httpUrl)) {
        options.push({url: list.find(httpUrl), bitrate: Number(rate.bit_rate) || 0, h265: Boolean(rate.is_h265)});
      }
    }
    // Prefer H.264: it plays everywhere, including iOS Files and older Windows players.
    options.sort((a, b) => (a.h265 - b.h265) || (b.bitrate - a.bitrate));
    if (options.length) return options[0].url;
    const list = video?.play_addr?.url_list;
    return Array.isArray(list) ? list.find(httpUrl) : null;
  }

  // Returns [{url, kind, source, videoId, title, bitrate}] found in one JSON document.
  function mediaFromJson(text, responseUrl) {
    let data;
    try { data = JSON.parse(text); } catch { return []; }
    const found = [];
    walk(data, (node, context) => {
      // B站: {dash: {video, audio}} or {durl: [...]} inside data / result / video_info.
      if ((node.dash && typeof node.dash === "object") || Array.isArray(node.durl)) {
        found.push(...bilibiliMedia(node, responseUrl));
        return null;
      }
      // Douyin aweme objects: {aweme_id, desc, video: {play_addr, bit_rate}}
      if (typeof node.aweme_id === "string" && node.video && typeof node.video === "object") {
        const url = bestDouyinUrl(node.video);
        if (url) {
          const variants = douyinVariants(node.video);
          found.push({url, kind: "file", source: "json", videoId: node.aweme_id,
            title: typeof node.desc === "string" ? node.desc : "", duration: Number(node.video.duration) / 1000 || 0,
            variants: variants.length > 1 ? variants : []});
        }
      }
      // X GraphQL tweet results: {rest_id, legacy: {full_text, extended_entities: {media: [...]}}}
      if (typeof node.rest_id === "string" && node.legacy && typeof node.legacy === "object") {
        return {tweetId: node.rest_id, title: typeof node.legacy.full_text === "string" ? node.legacy.full_text : ""};
      }
      // X media: {id_str, video_info: {duration_millis, variants: [{content_type, bitrate, url}]}}
      const variants = node.video_info?.variants;
      if (Array.isArray(variants)) {
        const mp4s = variants
          .filter((v) => v && v.content_type === "video/mp4" && httpUrl(v.url))
          .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
        const mp4 = mp4s[0];
        if (mp4) {
          const options = mp4s.map((v) => {
            const size = String(v.url).match(/\/(\d{2,5})x(\d{2,5})\//);
            const short = size ? Math.min(Number(size[1]), Number(size[2])) : 0;
            return {key: v.url, label: short ? `${short}p` : `${Math.round((Number(v.bitrate) || 0) / 1000)} kbps`,
              height: short, bitrate: Number(v.bitrate) || 0, url: v.url};
          });
          found.push({url: mp4.url, kind: "file", source: "json", videoId: context.tweetId || null,
            mediaId: node.id_str || null, title: context.title || "", bitrate: Number(mp4.bitrate) || 0,
            duration: Number(node.video_info.duration_millis) / 1000 || 0, variants: options.length > 1 ? options : []});
        }
      }
      return null;
    });
    if (!found.length) {
      // Generic fallback: absolute media URLs anywhere in the document.
      for (const match of text.matchAll(/https?:\\?\/\\?\/[^"'\s<>]+?\.(?:m3u8|mp4|mpd)(?:\?[^"'\s<>]*)?(?=["'\s<>]|$)/gi)) {
        const url = match[0].replace(/\\\//g, "/").replace(/\\u0026/gi, "&");
        const kind = /\.m3u8/i.test(url) ? "hls" : /\.mpd/i.test(url) ? "dash" : "file";
        found.push({url, kind, source: "json"});
        if (found.length >= 30) break;
      }
    }
    return found.filter((item) => httpUrl(item.url) && item.url !== responseUrl);
  }

  globalThis.ShiliuExtract = {host, onDomain, pageIdentity, mediaMatchesId, mediaFromJson, youtubeWatchUrl,
    playinfoFromHtml, bilibiliId};
})();
