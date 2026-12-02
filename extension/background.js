// Service worker: collects per-tab media candidates from content scripts and
// network observation, ranks them for the popup, and queues downloads.
import "./lib/hls.js";
import "./lib/extract.js";
import "./lib/rank.js";

const {rankCandidates} = globalThis.ShiliuRank;
const {pageIdentity, mediaMatchesId, youtubeWatchUrl} = globalThis.ShiliuExtract;
const DEFAULT_LOCAL_APP = "http://127.0.0.1:8765/";
const MAX_CANDIDATES = 150;
const SOURCE_PRIORITY = {json: 4, config: 3, network: 2, video: 1};
const DOWNLOADER = chrome.runtime.getURL("downloader.html");
const SELF_ORIGIN = new URL(DOWNLOADER).origin;

// The worker may be stopped at any time; state is mirrored to storage.session.
const states = new Map();
const saveTimers = new Map();
const referers = new Map(); // media URL -> Referer the page actually sent ("" = none)

function emptyState() {
  return {candidates: {}, videos: {}, order: 0, title: ""};
}

function load(tabId) {
  if (!states.has(tabId)) {
    const key = `tab:${tabId}`;
    states.set(tabId, chrome.storage.session.get(key).then((stored) => stored[key] || emptyState()));
  }
  return states.get(tabId);
}

function save(tabId) {
  clearTimeout(saveTimers.get(tabId));
  saveTimers.set(tabId, setTimeout(async () => {
    saveTimers.delete(tabId);
    const state = await load(tabId);
    await chrome.storage.session.set({[`tab:${tabId}`]: state}).catch(() => {});
    const count = Object.keys(state.candidates).length;
    chrome.action.setBadgeText({tabId, text: count ? (count > 9 ? "9+" : String(count)) : ""}).catch(() => {});
  }, 400));
}

function reset(tabId) {
  states.set(tabId, Promise.resolve(emptyState()));
  save(tabId);
}

function remember(map, key, value, limit = 400) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

async function addCandidate(tabId, raw, frame, exactFrame = true) {
  if (!raw || typeof raw.url !== "string" || !/^https?:\/\//i.test(raw.url)) return;
  if (!["file", "hls", "dash", "split"].includes(raw.kind)) return;
  // A DASH pair (B站) carries its audio file separately.
  if (raw.kind === "split" && !(typeof raw.audioUrl === "string" && /^https?:\/\//i.test(raw.audioUrl) && raw.audioUrl.length < 8192)) return;
  const state = await load(tabId);
  const old = state.candidates[raw.url];
  const item = old ? {...old} : {url: raw.url, kind: raw.kind, frame, order: state.order++, source: raw.source};
  if (old && (SOURCE_PRIORITY[raw.source] || 0) > (SOURCE_PRIORITY[old.source] || 0)) item.source = raw.source;
  if (raw.kind === "split") item.audioUrl = raw.audioUrl;
  const cleanUrls = (list) => (Array.isArray(list) ? list : [])
    .filter((url) => typeof url === "string" && /^https?:\/\//i.test(url) && url.length < 8192).slice(0, 3);
  if (raw.backupUrls) item.backupUrls = cleanUrls(raw.backupUrls);
  if (raw.audioBackupUrls) item.audioBackupUrls = cleanUrls(raw.audioBackupUrls);
  for (const field of ["videoId", "mediaId", "title", "duration", "bitrate", "size", "mime", "quality"]) {
    if (raw[field] && !item[field]) item[field] = typeof raw[field] === "string" ? raw[field].slice(0, 300) : raw[field];
  }
  // Content scripts know their exact frame; network events sometimes only know the origin.
  if (frame && (exactFrame || !item.frame)) item.frame = frame;
  if (raw.manifest && typeof raw.manifest === "object") {
    const {master, vod, duration, valid} = raw.manifest;
    const children = Array.isArray(raw.manifest.children) ? raw.manifest.children.slice(0, 20) : [];
    item.manifest = {master: !!master, vod: !!vod, duration: Number(duration) || 0, valid: !!valid, children};
  }
  if (referers.has(raw.url)) item.referer = referers.get(raw.url);
  state.candidates[raw.url] = item;
  const urls = Object.keys(state.candidates);
  if (urls.length > MAX_CANDIDATES) {
    urls.sort((a, b) => state.candidates[a].order - state.candidates[b].order);
    for (const url of urls.slice(0, urls.length - MAX_CANDIDATES)) delete state.candidates[url];
  }
  save(tabId);
}

// ---- network observation ------------------------------------------------

const SEGMENT_PATH = /\.(?:ts|m4s|m4a|aac|vtt|webvtt|key)$/i;
const FILE_PATH = /\.(?:mp4|webm|mov|m4v|flv|mkv)$/i;

function classify(url, mime) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const path = parsed.pathname.toLowerCase();
  if (parsed.hostname.endsWith("googlevideo.com")) return null; // MSE fragments
  if (path.endsWith(".m3u8") || mime.includes("mpegurl")) return "hls";
  if (path.endsWith(".mpd") || mime.includes("dash+xml")) return "dash";
  if (SEGMENT_PATH.test(path) || mime.includes("mp2t") || mime.includes("iso.segment")) return null;
  if (mime.startsWith("video/") || mime.startsWith("audio/") || FILE_PATH.test(path)) {
    if (mime.startsWith("audio/") && !FILE_PATH.test(path)) return null;
    return "file";
  }
  return null;
}

const fromSelf = (details) => (details.initiator || "").startsWith(SELF_ORIGIN) || details.tabId < 0;

chrome.webRequest.onBeforeRequest.addListener((details) => {
  if (details.tabId >= 0 && details.frameId === 0) reset(details.tabId);
}, {urls: ["<all_urls>"], types: ["main_frame"]});

chrome.webRequest.onSendHeaders.addListener((details) => {
  if (fromSelf(details)) return;
  const header = (details.requestHeaders || []).find((h) => h.name.toLowerCase() === "referer");
  remember(referers, details.url, header ? header.value : "");
}, {urls: ["<all_urls>"], types: ["media", "xmlhttprequest"]}, ["requestHeaders", "extraHeaders"]);

chrome.webRequest.onHeadersReceived.addListener((details) => {
  if (fromSelf(details) || (details.statusCode !== 200 && details.statusCode !== 206)) return;
  const headers = Object.fromEntries((details.responseHeaders || []).map((h) => [h.name.toLowerCase(), h.value || ""]));
  const mime = (headers["content-type"] || "").toLowerCase();
  const kind = classify(details.url, mime);
  if (!kind) return;
  const total = (headers["content-range"] || "").match(/\/(\d+)$/);
  const size = total ? Number(total[1]) : (details.statusCode === 200 ? Number(headers["content-length"]) || 0 : 0);
  const report = (frame) => addCandidate(details.tabId, {url: details.url, kind, source: "network", size, mime},
    frame, Boolean(details.documentUrl));
  if (details.documentUrl) report(details.documentUrl);
  else if (details.frameId === 0) chrome.tabs.get(details.tabId).then((tab) => report(tab.url), () => report(details.initiator || ""));
  else report(details.initiator || "");
}, {urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other"]}, ["responseHeaders"]);

chrome.tabs.onRemoved.addListener((tabId) => {
  states.delete(tabId);
  chrome.storage.session.remove(`tab:${tabId}`).catch(() => {});
});

// ---- downloader page ----------------------------------------------------

async function openDownloader() {
  const contexts = await chrome.runtime.getContexts({contextTypes: ["TAB"], documentUrls: [DOWNLOADER]});
  if (contexts.length && contexts[0].tabId >= 0) {
    await chrome.tabs.update(contexts[0].tabId, {active: true}).catch(() => {});
    return contexts[0].tabId;
  }
  const tab = await chrome.tabs.create({url: DOWNLOADER});
  return tab.id;
}

// Site name suffixes are noise in a file name.
const cleanTitle = (title) => title.replace(/_哔哩哔哩_bilibili$|\s*[-–|]\s*(YouTube|哔哩哔哩|bilibili)$/i, "").trim();

async function queueItem(tabId, item) {
  if (item.kind === "dash") throw new Error("这个视频是 DASH 格式（音视频分开），扩展暂不支持。可以交给电脑上的拾流。");
  const tab = await chrome.tabs.get(tabId);
  const id = crypto.randomUUID();
  const job = {
    id, url: item.url, audioUrl: item.audioUrl || null, kind: item.kind, frame: item.frame || tab.url, pageUrl: tab.url,
    backupUrls: item.backupUrls || [], audioBackupUrls: item.audioBackupUrls || [],
    referer: Object.prototype.hasOwnProperty.call(item, "referer") ? item.referer : null,
    title: cleanTitle(item.title || tab.title || ""), expectedDuration: item.manifest?.duration || item.duration || 0,
    status: "queued", created: Date.now(),
  };
  await chrome.storage.session.set({[`job:${id}`]: job});
  await openDownloader();
  return id;
}

async function queueDownload(tabId, url) {
  const state = await load(tabId);
  const item = state.candidates[url];
  if (!item) throw new Error("这个候选已失效，请刷新页面后重试。");
  return queueItem(tabId, item);
}

const durationClose = (a, b) => a > 0 && b > 0 && Math.abs(a - b) <= Math.max(2, b * 0.01);
const byBitrate = (list) => [...list].sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
const NOT_FOUND = "没有找到这个视频的下载地址。请让它播放几秒后再点一次；仍不行可以交给电脑上的拾流。";

// Which captured media belongs to the <video> the user clicked?
async function pickForVideo(tabId, frame, video) {
  const state = await load(tabId);
  const tab = await chrome.tabs.get(tabId);
  const all = Object.values(state.candidates);
  // 1. X: the poster names the media id; the site's API data lists that media's MP4 files.
  if (video.mediaId) {
    const match = all.filter((item) => item.kind === "file" && item.mediaId === video.mediaId);
    if (match.length) return byBitrate(match);
  }
  // 2. The work the element belongs to: X post, Douyin feed item, or the work named in the page URL.
  const workId = video.postId || pageIdentity(tab.url)?.id;
  if (workId) {
    const match = all.filter((item) => (item.kind === "file" || item.kind === "split") &&
      (item.videoId === workId || mediaMatchesId(item.url, workId)));
    const timed = match.filter((item) => durationClose(item.duration, video.duration));
    if (timed.length) return byBitrate(timed);
    if (match.length) return byBitrate(match);
  }
  // 3. The element plays an ordinary URL.
  if (/^https?:\/\//i.test(video.src)) {
    if (!state.candidates[video.src]) {
      await addCandidate(tabId, {url: video.src, kind: /\.m3u8(?:[?#]|$)/i.test(video.src) ? "hls" : "file", source: "video"}, frame);
    }
    return state.candidates[video.src];
  }
  // 4. Segmented (MSE, blob:) playback: a stream requested from the same frame,
  //    preferring a playlist whose length matches the video.
  const local = all.filter((item) => item.frame === frame);
  const {items} = rankCandidates(local, {[frame]: [video]}, tab.url);
  const streams = items.filter((item) => item.score > 0 && item.kind !== "file");
  const timed = streams.filter((item) => item.manifest?.vod && durationClose(item.manifest.duration, video.duration));
  if (timed.length) return timed[0];
  if (streams.length === 1 || (streams.length > 1 && streams[0].score - streams[1].score >= 100)) return streams[0];
  if (streams.length > 1) throw new Error("这个网页同时加载了多个视频流，无法确定是哪一个。请点扩展图标，在列表里手动选择。");
  return null;
}

// ---- hand-off to 拾流 on this computer ----------------------------------

const NOT_RUNNING = "电脑上的拾流没有运行。请先双击 start_web.cmd 启动它，再点一次。";

// The workbench address can be changed in storage (tests use a random port);
// only loopback addresses are accepted.
async function localApp() {
  const {localApp: saved} = await chrome.storage.local.get("localApp");
  try {
    const url = new URL(saved || DEFAULT_LOCAL_APP);
    if (url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)) return url.origin + "/";
  } catch { /* fall back */ }
  return DEFAULT_LOCAL_APP;
}

// Any HTTP answer means the service is up; the workbench itself refuses
// cross-origin API use, so an opaque response is all we need.
async function localAppRunning(base) {
  try {
    await fetch(base + "api/health", {mode: "no-cors", cache: "no-store", signal: AbortSignal.timeout(2500)});
    return true;
  } catch {
    return false;
  }
}

// Opens the workbench with the address filled in; the user starts the task there.
async function handOff(tab, url) {
  const base = await localApp();
  if (!(await localAppRunning(base))) throw new Error(NOT_RUNNING);
  await chrome.tabs.create({url: base + "#url=" + encodeURIComponent(url), index: tab.index + 1});
}

function cleanVideo(raw) {
  const text = (value, pattern) => (typeof value === "string" && pattern.test(value) ? value : null);
  return {
    src: typeof raw?.src === "string" ? raw.src.slice(0, 8192) : "",
    tag: "video",
    duration: Number.isFinite(raw?.duration) ? raw.duration : 0,
    area: Number.isFinite(raw?.area) ? raw.area : 0,
    ready: Number(raw?.ready) || 0,
    mediaId: text(raw?.mediaId, /^\d{1,25}$/),
    postId: text(raw?.postId, /^\d{1,25}$/),
    youtubeUrl: typeof raw?.youtubeUrl === "string" ? youtubeWatchUrl(raw.youtubeUrl) : null,
  };
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const tabId = sender.tab?.id;
  if (message?.type === "candidates" && tabId >= 0 && sender.origin !== SELF_ORIGIN) {
    (async () => {
      const state = await load(tabId);
      if (message.isTop && message.title) state.title = String(message.title).slice(0, 300);
      for (const item of (message.items || []).slice(0, 100)) await addCandidate(tabId, item, message.frame);
    })();
    return false;
  }
  if (message?.type === "videos" && tabId >= 0 && sender.origin !== SELF_ORIGIN) {
    load(tabId).then((state) => {
      if (typeof message.frame === "string") state.videos[message.frame] = (message.videos || []).slice(0, 20);
      if (message.isTop && message.title) state.title = String(message.title).slice(0, 300);
      save(tabId);
    });
    return false;
  }
  if (message?.type === "downloadVideo" && tabId >= 0 && sender.origin !== SELF_ORIGIN) {
    const frame = typeof message.frame === "string" ? message.frame : sender.url;
    const video = cleanVideo(message.video);
    // YouTube's segmented protocol is out of the extension's reach; yt-dlp in
    // the desktop 拾流 handles it, so pass that exact video over.
    if (video.youtubeUrl || pageIdentity(frame)?.site === "youtube") {
      const target = video.youtubeUrl || youtubeWatchUrl(frame);
      (target ? handOff(sender.tab, target) : Promise.reject(new Error("无法确定是哪个 YouTube 视频。请打开这个视频的播放页后再点。")))
        .then(() => reply({ok: true, handoff: true}), (error) => reply({ok: false, error: error.message, youtube: true}));
      return true;
    }
    pickForVideo(tabId, frame, video)
      .then((item) => {
        if (!item) throw new Error(NOT_FOUND);
        return queueItem(tabId, item);
      })
      .then((id) => reply({ok: true, id}), (error) => reply({ok: false, error: error.message}));
    return true;
  }
  if (message?.type === "sendToPc" && tabId >= 0) {
    // Only this tab's own address, or a YouTube video URL, may be handed over.
    const target = (typeof message.url === "string" && youtubeWatchUrl(message.url)) || sender.tab.url || "";
    (/^https?:/i.test(target) ? handOff(sender.tab, target) : Promise.reject(new Error("这个网页的地址不能交给拾流。")))
      .then(() => reply({ok: true}), (error) => reply({ok: false, error: error.message}));
    return true;
  }
  // Popup / downloader requests come from extension pages only.
  if (sender.origin !== SELF_ORIGIN) return false;
  if (message?.type === "list") {
    (async () => {
      const tab = await chrome.tabs.get(message.tabId);
      const state = await load(message.tabId);
      const ranked = rankCandidates(Object.values(state.candidates), state.videos, tab.url);
      reply({ok: true, pageUrl: tab.url, title: tab.title || state.title, ...ranked});
    })().catch((error) => reply({ok: false, error: error.message}));
    return true;
  }
  if (message?.type === "download") {
    queueDownload(message.tabId, message.url)
      .then((id) => reply({ok: true, id}), (error) => reply({ok: false, error: error.message}));
    return true;
  }
  return false;
});
