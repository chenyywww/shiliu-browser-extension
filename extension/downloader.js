"use strict";
// Download runner (extension tab). Replaces download_hls.py's requests +
// ThreadPoolExecutor + FFmpeg with fetch + a promise pool + mux.js.
const HLS = globalThis.ShiliuHLS;
const MP4 = globalThis.ShiliuMP4;
const DASH = globalThis.ShiliuDASH;
const $ = (selector) => document.querySelector(selector);
const CONCURRENCY = 6;
const BLOB_CHUNK = 32 * 1024 * 1024;
const HEADER_RULE_ID = 1;

const jobs = new Map();
const controllers = new Map();
const held = new Map(); // job id -> {blob, filename} kept after a failed duration check
let running = false;

const labels = {queued: "排队中", running: "处理中", done: "已保存", failed: "未成功", cancelled: "已取消", interrupted: "已中断"};

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
}
function bytes(value) {
  if (!value) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let n = value, i = 0;
  while (n >= 1024 && i < 3) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}
function hostOf(url) { try { return new URL(url).hostname; } catch { return ""; } }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- persistence and UI -------------------------------------------------

async function persist(job) {
  const {progress, ...stored} = job;
  await chrome.storage.session.set({[`job:${job.id}`]: stored}).catch(() => {});
}

async function update(job, patch, store = true) {
  Object.assign(job, patch);
  render();
  if (store) await persist(job);
}

function render() {
  const list = [...jobs.values()].sort((a, b) => b.created - a.created);
  $("#empty").hidden = list.length > 0;
  $("#jobs").innerHTML = list.map((job) => {
    const p = job.progress || {};
    const percent = job.status === "done" ? 100 : Math.round((p.fraction || 0) * 1000) / 10;
    const detail = job.status === "running"
      ? [job.message, p.detail, p.received ? bytes(p.received) : "", p.speed ? bytes(p.speed) + "/秒" : ""].filter(Boolean).join(" · ")
      : job.status === "done" ? job.output || "" : job.message || "";
    const actions = [];
    if (job.status === "running" || job.status === "queued") actions.push(`<button data-action="cancel" data-id="${job.id}">取消</button>`);
    if (["failed", "cancelled", "interrupted"].includes(job.status)) actions.push(`<button data-action="retry" data-id="${job.id}">重试</button>`);
    if (held.has(job.id)) actions.push(`<button data-action="keep" data-id="${job.id}">仍然保存</button>`);
    if (job.status === "done" && job.downloadId) actions.push(`<button data-action="show" data-id="${job.id}">打开所在文件夹</button>`);
    return `<li class="job" data-id="${job.id}" data-status="${job.status}" data-output="${escapeHTML(job.output || "")}">
      <div class="job-head"><div class="job-title">${escapeHTML(job.title || hostOf(job.pageUrl) || job.url)}</div>
        <span class="job-status">${labels[job.status] || job.status}${{hls: " · HLS", split: " · DASH", dash: " · DASH"}[job.kind] || ""}</span></div>
      <div class="bar"><div style="width:${percent}%"></div></div>
      <div class="job-foot"><span class="muted small">${escapeHTML(detail)}</span><span class="job-actions">${actions.join("")}</span></div>
      ${job.error ? `<div class="job-error small">${escapeHTML(job.error)}</div>` : ""}
    </li>`;
  }).join("");
}

document.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const job = jobs.get(button.dataset.id);
  if (!job) return;
  if (button.dataset.action === "cancel") {
    if (job.status === "queued") await update(job, {status: "cancelled", message: "已移出队列"});
    controllers.get(job.id)?.abort();
  } else if (button.dataset.action === "retry") {
    held.delete(job.id);
    await update(job, {status: "queued", error: "", message: "", progress: null, created: Date.now()});
    pump();
  } else if (button.dataset.action === "keep") {
    const kept = held.get(job.id);
    held.delete(job.id);
    try {
      const saved = await saveBlob(kept.blob, kept.filename);
      await update(job, {status: "done", output: saved.filename, downloadId: saved.id, error: ""});
    } catch (error) {
      await update(job, {status: "failed", error: error.message});
    }
  } else if (button.dataset.action === "show") {
    chrome.downloads.show(job.downloadId);
  }
});

// ---- request headers ----------------------------------------------------

// Requests from this page carry the extension's origin. Present them the way
// the video page did: its Referer/Origin, or none if the page sent none
// (site_handlers/playerrecord.py: that CDN rejects media requests with a Referer).
async function applyHeaderRule(job) {
  let requestHeaders;
  if (job.referer === "") {
    requestHeaders = [{header: "referer", operation: "remove"}, {header: "origin", operation: "remove"}];
  } else {
    const referer = job.referer || job.frame || job.pageUrl;
    requestHeaders = [{header: "referer", operation: "set", value: referer}];
    try { requestHeaders.push({header: "origin", operation: "set", value: new URL(referer).origin}); } catch { /* ignore */ }
  }
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [HEADER_RULE_ID],
    addRules: [{
      id: HEADER_RULE_ID, priority: 1,
      action: {type: "modifyHeaders", requestHeaders},
      condition: {initiatorDomains: [chrome.runtime.id], resourceTypes: ["xmlhttprequest", "other"]},
    }],
  });
}
const clearHeaderRule = () => chrome.declarativeNetRequest.updateSessionRules({removeRuleIds: [HEADER_RULE_ID]}).catch(() => {});

// ---- fetching -----------------------------------------------------------

// Byte-range playlists whose server ignores Range: the whole file, fetched once per job.
const wholeFiles = new Map();

function cut(bytes, range) {
  if (bytes.length <= range.end) throw new Error("文件比清单记录的短，可能已失效。");
  return bytes.subarray(range.start, range.end + 1);
}

async function fetchBytes(url, {signal, range, onData} = {}) {
  if (range && wholeFiles.has(url)) return cut(await wholeFiles.get(url), range);
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    let received = 0;
    try {
      const headers = range ? {Range: `bytes=${range.start}-${range.end}`} : undefined;
      const response = await fetch(url, {signal, headers, credentials: "include", cache: "no-store"});
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      if (range && response.status === 200) {
        if (!wholeFiles.has(url)) {
          wholeFiles.set(url, readAll(response, onData).catch((error) => { wholeFiles.delete(url); throw error; }));
        } else {
          response.body.cancel().catch(() => {});
        }
        return cut(await wholeFiles.get(url), range);
      }
      if (range && response.status !== 206) throw new Error("服务器不支持按字节范围读取");
      const reader = response.body.getReader();
      const chunks = [];
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;
        onData?.(value.length);
      }
      const out = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
      return out;
    } catch (error) {
      if (signal?.aborted) throw error;
      onData?.(-received);
      lastError = error;
      await sleep(600 * (attempt + 1));
    }
  }
  throw new Error(`读取失败：${hostOf(url)}（${lastError?.message || "未知错误"}）`);
}

async function readAll(response, onData) {
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    onData?.(value.length);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

async function fetchText(url, signal) {
  return new TextDecoder().decode(await fetchBytes(url, {signal}));
}

// Collected output: chunks move into Blobs regularly so the JS heap stays small.
class Sink {
  constructor() { this.blobs = []; this.pending = []; this.pendingSize = 0; this.size = 0; }
  push(part) {
    this.pending.push(part);
    this.pendingSize += part.byteLength;
    this.size += part.byteLength;
    if (this.pendingSize >= BLOB_CHUNK) this.seal();
  }
  seal() {
    if (this.pending.length) this.blobs.push(new Blob(this.pending));
    this.pending = [];
    this.pendingSize = 0;
  }
  blob(head, type) {
    this.seal();
    return new Blob(head ? [head, ...this.blobs] : this.blobs, {type});
  }
}

// Progress on the extension icon of the tab the video came from.
const badgeState = new Map(); // job id -> last text sent
function badge(job, text, color) {
  if (!Number.isInteger(job.tabId) || badgeState.get(job.id) === text) return;
  badgeState.set(job.id, text);
  chrome.runtime.sendMessage({type: "badge", tabId: job.tabId, text, color}).catch(() => {});
}
function badgeDone(job, delay) {
  badgeState.delete(job.id);
  if (!Number.isInteger(job.tabId)) return;
  setTimeout(() => chrome.runtime.sendMessage({type: "badge", tabId: job.tabId, done: true}).catch(() => {}), delay);
}

function notify(job, ok, text) {
  chrome.notifications.create(`shiliu:${job.id}`, {
    type: "basic", iconUrl: "icons/icon128.png",
    title: ok ? "下载完成" : "下载未成功",
    message: `${job.title || hostOf(job.pageUrl) || "视频"}\n${text}`.slice(0, 300),
  }).catch(() => {});
}

class Meter {
  constructor(job) { this.job = job; this.received = 0; this.started = performance.now(); this.lastDraw = 0; }
  add(count) { this.received += count; this.draw(); }
  draw(force = false, extra = {}) {
    const now = performance.now();
    if (!force && now - this.lastDraw < 250) return;
    this.lastDraw = now;
    const seconds = (now - this.started) / 1000;
    this.job.progress = {...this.job.progress, ...extra, received: this.received, speed: seconds > 1 ? this.received / seconds : 0};
    const fraction = this.job.progress.fraction;
    if (Number.isFinite(fraction)) badge(this.job, `${Math.min(99, Math.floor(fraction * 100))}%`);
    render();
  }
}

// ---- HLS ----------------------------------------------------------------

function makeDecryptor(signal) {
  const keys = new Map();
  return async (data, key) => {
    if (!keys.has(key.url)) {
      keys.set(key.url, fetchBytes(key.url, {signal}).then((raw) => {
        if (raw.length !== 16) throw new Error("加密密钥长度不正确。");
        return crypto.subtle.importKey("raw", raw, "AES-CBC", false, ["decrypt"]);
      }));
    }
    return new Uint8Array(await crypto.subtle.decrypt({name: "AES-CBC", iv: key.iv}, await keys.get(key.url), data));
  };
}

// Download segments concurrently, hand them to `deliver` strictly in playlist order.
async function fetchOrdered(entries, {signal, decrypt, meter, progress, deliver}) {
  const total = entries.length;
  const ready = new Array(total);
  let nextWrite = 0;
  let nextFetch = 0;
  const drain = () => {
    while (nextWrite < total && ready[nextWrite]) {
      const data = ready[nextWrite];
      ready[nextWrite] = null;
      deliver(data, nextWrite);
      nextWrite++;
    }
  };
  async function worker() {
    while (nextFetch < total) {
      const index = nextFetch++;
      const entry = entries[index];
      let data = await fetchBytes(entry.url, {signal, range: entry.range, onData: (n) => meter.add(n)});
      if (entry.key) data = await decrypt(data, entry.key);
      ready[index] = data;
      progress();
      drain();
    }
  }
  await Promise.all(Array.from({length: Math.min(CONCURRENCY, total)}, worker));
  drain();
  if (nextWrite !== total) throw new Error("分段没有全部处理完成。");
}

async function downloadHls(job, signal) {
  const meter = new Meter(job);
  const decrypt = makeDecryptor(signal);
  await update(job, {message: "读取播放清单"}, false);
  let url = job.url;
  let rows = HLS.lines(await fetchText(url, signal));
  if (rows[0] !== "#EXTM3U") throw new Error("地址返回的不是 HLS 播放清单，可能已过期。请刷新视频页面后重试。");
  const variant = HLS.selectVariant(url, rows, job.choice || null);
  const label = variant && variant.width ? ` · ${variant.width}×${variant.height}` : "";
  if (job.audioOnly) {
    if (!variant?.audio) throw new Error("这个视频的声音没有单独的音轨，暂时不能只下载音频。");
    return downloadHlsAudio(job, signal, variant.audio, meter, decrypt);
  }
  if (variant?.audio) return downloadSeparateTracks(job, signal, variant, label, meter, decrypt);
  if (variant) {
    url = variant.url;
    rows = HLS.lines(await fetchText(url, signal));
  }
  const plan = HLS.mediaEntries(rows, url);
  const total = plan.entries.length;
  await update(job, {message: `共 ${total} 个分段${label}`, expectedDuration: plan.duration}, false);

  const fmp4 = Boolean(plan.map);
  let head = fmp4 ? await fetchBytes(plan.map.url, {signal, range: plan.map.range}) : null;
  const sink = new Sink();
  const raw = new Sink();
  const transmux = fmp4 ? null : new muxjs.mp4.Transmuxer({remux: true});
  let muxed = null; // null = undecided, true = mux.js output, false = raw TS
  let outputType = "";
  if (transmux) {
    transmux.on("data", (segment) => {
      if (!head) head = new Uint8Array(segment.initSegment);
      outputType = segment.type;
      sink.push(new Uint8Array(segment.data));
    });
  }
  let done = 0;
  await fetchOrdered(plan.entries, {
    signal, decrypt, meter,
    progress: () => { done++; meter.draw(false, {fraction: done / total, detail: `${done}/${total} 段`}); },
    deliver: (data) => {
      if (fmp4) { sink.push(data); return; }
      data = HLS.cleanSegment(data).payload;
      if (muxed !== true) raw.push(data);
      if (muxed !== false) {
        const before = sink.size;
        transmux.push(data);
        transmux.flush();
        // Audio alone from a segment that has video: mux.js can't read that video (e.g. H.265).
        if (muxed === null) muxed = sink.size > before && !(outputType === "audio" && HLS.tsHasVideo(data));
      }
    },
  });
  meter.draw(true, {fraction: 1, detail: `${total}/${total} 段`});

  if (fmp4 || muxed) {
    if (!head) throw new Error("没有生成视频头信息，无法封装 MP4。");
    MP4.setDuration(head, plan.duration);
    if (!MP4.trackKinds(head).includes("vide")) {
      // A playlist with sound only (e.g. a separate audio track): say so instead of a picture-less .mp4.
      return {blob: sink.blob(head, "audio/mp4"), ext: ".m4a", duration: plan.duration, verify: true,
        note: "这个地址只有声音，没有画面，已保存为 .m4a。要下载完整视频，请在视频上点“下载”，或在弹窗里选择 master 清单。"};
    }
    return {blob: sink.blob(head, "video/mp4"), ext: ".mp4", duration: plan.duration, verify: true};
  }
  // mux.js could not read these streams (e.g. HEVC); keep the original TS.
  return {blob: raw.blob(null, "video/mp2t"), ext: ".ts", duration: plan.duration, verify: false,
    note: "此视频的编码无法在浏览器内转成 MP4，已保存为 TS 文件（VLC、PotPlayer 可播放）。"};
}

async function downloadHlsAudio(job, signal, audioUrl, meter, decrypt) {
  const plan = HLS.mediaEntries(HLS.lines(await fetchText(audioUrl, signal)), audioUrl);
  const total = plan.entries.length;
  await update(job, {message: `仅音频 · ${total} 段`, expectedDuration: plan.duration}, false);
  const reader = await trackReader(plan, "音轨", signal);
  const sink = new Sink();
  const writer = soloWriter(sink);
  let done = 0;
  await fetchOrdered(plan.entries, {
    signal, decrypt, meter,
    progress: () => { done++; meter.draw(false, {fraction: done / total, detail: `${done}/${total} 段`}); },
    deliver: (data, index) => {
      const fragment = reader.fragment(data, index);
      if (!fragment) return;
      writer.onInit(reader.init());
      writer.onFragment(fragment);
    },
  });
  meter.draw(true, {fraction: 1});
  return audioResult(sink, writer, plan.duration);
}

// One track of a separate-audio stream as fMP4 fragments: native segments
// (EXT-X-MAP) as they are, TS segments converted by mux.js.
async function trackReader(plan, name, signal) {
  const starts = [];
  let time = 0;
  for (const entry of plan.entries) { starts.push(time); time += entry.duration; }
  let init = plan.map ? await fetchBytes(plan.map.url, {signal, range: plan.map.range}) : null;
  let output = [];
  let transmux = null;
  if (!plan.map) {
    transmux = new muxjs.mp4.Transmuxer({remux: true});
    transmux.on("data", (segment) => {
      if (!init) init = new Uint8Array(segment.initSegment);
      output.push(new Uint8Array(segment.data));
    });
  }
  return {
    init: () => init,
    fragment(data, index) {
      if (plan.map) return {start: starts[index], bytes: data, source: plan.entries[index].range?.start ?? 0};
      output = [];
      transmux.push(HLS.cleanSegment(data).payload);
      transmux.flush();
      if (!output.length) {
        // A trailing sliver may hold no complete frame; an empty first segment means mux.js can't read it.
        if (!init) throw new Error(`${name}的编码无法在浏览器内处理。可以交给电脑上的拾流。`);
        return null;
      }
      const bytes = output.length === 1 ? output[0] : new Uint8Array(output.reduce((n, p) => n + p.length, 0));
      if (output.length > 1) { let o = 0; for (const p of output) { bytes.set(p, o); o += p.length; } }
      return {start: starts[index], bytes, source: 0};
    },
  };
}

// One track on its own (video-only MPD, or audio only): fragments renumbered,
// per-file indexes dropped.
function soloWriter(sink) {
  const sequence = {next: 1};
  let init = null;
  return {
    onInit: (bytes) => { if (!init) init = bytes; },
    onFragment: (fragment) => {
      const result = MP4.rewriteFragment(fragment.bytes, {sequence, outOffset: init.length + sink.size, sourceOffset: fragment.source});
      for (const part of result.parts) sink.push(part);
    },
    init: () => init,
  };
}

function audioResult(sink, writer, duration) {
  const init = writer.init();
  if (!init) throw new Error("音轨没有可用的数据。");
  MP4.setDuration(init, duration);
  return {blob: sink.blob(init, "audio/mp4"), ext: ".m4a", duration, verify: true};
}

// Writes video fragments in order, slotting in each audio fragment before the
// first video fragment that starts after it.
function interleaver(sink, audioFragments, audioInit) {
  const sequence = {next: 1};
  let merged = null;
  let nextAudio = 0;
  const write = (fragment, trackMap) => {
    const result = MP4.rewriteFragment(fragment.bytes, {
      trackMap, sequence, outOffset: merged.init.length + sink.size, sourceOffset: fragment.source,
    });
    for (const part of result.parts) sink.push(part);
  };
  return {
    video(fragment, videoInit) {
      if (!merged) merged = MP4.mergeInit(videoInit, audioInit);
      while (nextAudio < audioFragments.length && audioFragments[nextAudio].start <= fragment.start) {
        write(audioFragments[nextAudio], merged.audioMap);
        audioFragments[nextAudio++] = null;
      }
      write(fragment, null);
    },
    finish() {
      if (!merged) throw new Error("视频轨没有可用的数据。");
      while (nextAudio < audioFragments.length) write(audioFragments[nextAudio++], merged.audioMap);
      return merged.init;
    },
  };
}

// Video and audio come as two playlists (site_handlers/playerrecord.py):
// download both and merge them into one MP4, fragments interleaved by time.
async function downloadSeparateTracks(job, signal, variant, label, meter, decrypt) {
  const [videoRows, audioRows] = await Promise.all([variant.url, variant.audio].map(async (u) => HLS.lines(await fetchText(u, signal))));
  const videoPlan = HLS.mediaEntries(videoRows, variant.url);
  const audioPlan = HLS.mediaEntries(audioRows, variant.audio);
  const total = videoPlan.entries.length + audioPlan.entries.length;
  await update(job, {message: `视频 ${videoPlan.entries.length} 段 + 独立音轨 ${audioPlan.entries.length} 段${label}`,
    expectedDuration: videoPlan.duration}, false);
  let done = 0;
  const progress = () => { done++; meter.draw(false, {fraction: done / total, detail: `${done}/${total} 段`}); };

  // Audio first: it is small, and kept until its place among the video fragments.
  const audio = await trackReader(audioPlan, "音轨", signal);
  const audioFragments = [];
  await fetchOrdered(audioPlan.entries, {signal, decrypt, meter, progress, deliver: (data, index) => {
    const fragment = audio.fragment(data, index);
    if (fragment) audioFragments.push(fragment);
  }});
  if (!audio.init() || !audioFragments.length) throw new Error("独立音轨没有可用的数据。");

  const video = await trackReader(videoPlan, "视频", signal);
  const sink = new Sink();
  const writer = interleaver(sink, audioFragments, audio.init());
  let checked = false;
  await fetchOrdered(videoPlan.entries, {signal, decrypt, meter, progress, deliver: (data, index) => {
    const fragment = video.fragment(data, index);
    if (!fragment) return;
    if (!checked) {
      checked = true;
      if (!MP4.trackKinds(video.init()).includes("vide")) {
        throw new Error("视频轨的编码（可能是 H.265）无法在浏览器内处理。可以交给电脑上的拾流。");
      }
    }
    writer.video(fragment, video.init());
  }});
  const init = writer.finish();
  meter.draw(true, {fraction: 1, detail: `${total}/${total} 段`});
  MP4.setDuration(init, videoPlan.duration);
  return {blob: sink.blob(init, "video/mp4"), ext: ".mp4", duration: videoPlan.duration, verify: true};
}

// ---- byte-range reading ---------------------------------------------------
// B站's video servers (bilivideo.com, akamaized.net) refuse plain GETs and
// open-ended ranges; like the site's player, read in closed ranges.

const DEFAULT_RANGE_CHUNK = 8 * 1024 * 1024;

async function rangeChunkSize() {
  const {rangeChunk} = await chrome.storage.local.get("rangeChunk");
  const value = Number(rangeChunk);
  return value >= 64 * 1024 && value <= 32 * 1024 * 1024 ? Math.floor(value) : DEFAULT_RANGE_CHUNK;
}

// One closed range, retried; also accepts a server that ignores Range on the first chunk.
async function fetchRange(url, start, end, signal, meter) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    let received = 0;
    const count = (n) => { received += n; meter.add(n); };
    try {
      const response = await fetch(url, {signal, headers: {Range: `bytes=${start}-${end}`}, credentials: "include", cache: "no-store"});
      if (response.status === 200 && start === 0) {
        const bytes = await readAll(response, count);
        return {bytes, total: bytes.length, type: response.headers.get("content-type") || ""};
      }
      if (response.status !== 206) {
        const error = new Error(`HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      const match = (response.headers.get("content-range") || "").match(/^bytes (\d+)-(\d+)\/(\d+)$/);
      if (!match || Number(match[1]) !== start) throw new Error("服务器返回的字节范围不对");
      const bytes = await readAll(response, count);
      if (bytes.length !== Number(match[2]) - start + 1) throw new Error("分块没有完整下载");
      return {bytes, total: Number(match[3]), type: response.headers.get("content-type") || ""};
    } catch (error) {
      if (signal?.aborted) throw error;
      meter.add(-received);
      lastError = error;
      // Refusals do not improve with retries; let the caller try another server.
      if (error.status === 403 || error.status === 404 || error.status === 567) break;
      await sleep(600 * (attempt + 1));
    }
  }
  const error = new Error(`读取失败：${hostOf(url)}（${lastError?.message || "未知错误"}）`);
  error.status = lastError?.status;
  throw error;
}

// First chunk from the first server that answers (main address, then backups).
async function openRanged(urls, signal, meter, chunk) {
  let lastError;
  for (const url of urls) {
    try {
      const first = await fetchRange(url, 0, chunk - 1, signal, meter);
      if (first.type.startsWith("text/html")) throw new Error("地址返回的是网页而不是视频，可能已过期。");
      return {url, urls, total: first.total, first: first.bytes, position: first.bytes.length, type: first.type, chunk};
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
    }
  }
  const status = lastError?.status;
  throw new Error(status === 403 || status === 567
    ? `视频服务器拒绝了请求（HTTP ${status}），备用地址也不可用。请刷新视频页面，播放几秒后再下载。`
    : lastError?.message || "无法读取视频文件。");
}

// Yields the rest of the file chunk by chunk after openRanged(). A server may
// start refusing midway (seen on B站); continue on a backup address that
// serves the same file, from the same byte position.
async function* rangedRest(track, signal, meter) {
  let position = track.position;
  while (position < track.total) {
    const end = Math.min(position + track.chunk, track.total) - 1;
    let result;
    try {
      result = await fetchRange(track.url, position, end, signal, meter);
    } catch (error) {
      if (signal?.aborted || !(error.status === 403 || error.status === 567)) throw error;
      for (const url of track.urls.filter((candidate) => candidate !== track.url)) {
        try {
          const other = await fetchRange(url, position, end, signal, meter);
          if (other.total !== track.total) continue;
          track.url = url;
          result = other;
          break;
        } catch (otherError) {
          if (signal?.aborted) throw otherError;
        }
      }
      if (!result) throw error;
    }
    position += result.bytes.length;
    yield result.bytes;
  }
}

// ---- DASH pair (B站): one fragmented MP4 file per track ------------------

async function readTrack(track, signal, meter, totalLength, {onInit, onFragment}) {
  const reader = new MP4.FragmentReader({onInit, onFragment});
  const draw = () => totalLength && meter.draw(false, {fraction: Math.min(0.999, meter.received / totalLength)});
  reader.feed(track.first);
  track.first = null;
  draw();
  for await (const bytes of rangedRest(track, signal, meter)) {
    reader.feed(bytes);
    draw();
  }
  reader.end();
}

async function downloadSplit(job, signal) {
  const meter = new Meter(job);
  const chunk = await rangeChunkSize();
  if (job.audioOnly) {
    await update(job, {message: "仅音频"}, false);
    const track = await openRanged([job.audioUrl, ...(job.audioBackupUrls || [])], signal, meter, chunk);
    const sink = new Sink();
    const writer = soloWriter(sink);
    await readTrack(track, signal, meter, track.total, writer);
    meter.draw(true, {fraction: 1});
    return audioResult(sink, writer, job.expectedDuration || 0);
  }
  await update(job, {message: `下载视频轨和音轨${job.qualityLabel ? " · " + job.qualityLabel : ""}`}, false);
  const videoUrls = [job.url, ...(job.backupUrls || [])];
  const audioUrls = [job.audioUrl, ...(job.audioBackupUrls || [])];
  // First chunk of each: learns both sizes for progress. Audio is read fully, then video streams.
  const [videoTrack, audioTrack] = await Promise.all([
    openRanged(videoUrls, signal, meter, chunk), openRanged(audioUrls, signal, meter, chunk)]);
  const totalLength = videoTrack.total + audioTrack.total;
  let audioInit = null;
  const audioFragments = [];
  await readTrack(audioTrack, signal, meter, totalLength, {
    onInit: (init) => { audioInit = init; },
    onFragment: (fragment) => audioFragments.push(fragment),
  });
  if (!audioInit || !audioFragments.length) throw new Error("音轨没有可用的数据。");
  const sink = new Sink();
  const writer = interleaver(sink, audioFragments, audioInit);
  let videoInit = null;
  await readTrack(videoTrack, signal, meter, totalLength, {
    onInit: (init) => { videoInit = init; },
    onFragment: (fragment) => writer.video(fragment, videoInit),
  });
  const init = writer.finish();
  meter.draw(true, {fraction: 1});
  const duration = job.expectedDuration || 0;
  MP4.setDuration(init, duration);
  return {blob: sink.blob(init, "video/mp4"), ext: ".mp4", duration, verify: true};
}

// ---- DASH (MPD) ---------------------------------------------------------
// Generic MPD streams: segmented (SegmentTemplate / SegmentList) or one file
// per track (SegmentBase). Video and audio are merged into one MP4, which
// the MPD-only approach of downloading tracks separately cannot give.

// One track as fMP4 fragments; `report(fraction)` gives this track's progress.
async function readDashTrack(rep, signal, meter, report, handlers) {
  const reader = new MP4.FragmentReader(handlers);
  if (rep.file) {
    // Single file: read in closed ranges like B站, which some CDNs require.
    const track = await openRanged([rep.file], signal, meter, await rangeChunkSize());
    reader.feed(track.first);
    let received = track.first.length;
    track.first = null;
    report(received / track.total);
    for await (const bytes of rangedRest(track, signal, meter)) {
      reader.feed(bytes);
      received += bytes.length;
      report(received / track.total);
    }
    reader.end();
    return;
  }
  if (rep.init) reader.feed(await fetchBytes(rep.init.url, {signal, range: rep.init.range}));
  const total = rep.segments.length;
  let done = 0;
  await fetchOrdered(rep.segments, {
    signal, decrypt: null, meter,
    progress: () => { done++; report(done / total); },
    deliver: (data, index) => {
      reader.startFile(rep.segments[index].range?.start ?? 0);
      reader.feed(data);
    },
  });
  reader.end();
}

async function downloadDash(job, signal) {
  const meter = new Meter(job);
  await update(job, {message: "读取 MPD 清单"}, false);
  const mpd = DASH.parseMPD(await fetchText(job.url, signal), job.url);
  const {video, audio} = DASH.pickTracks(mpd, job.audioOnly ? {audioOnly: true} : job.choice || null);
  if (!video) {
    await update(job, {message: "DASH · 仅音频", expectedDuration: mpd.duration}, false);
    const sink = new Sink();
    const writer = soloWriter(sink);
    await readDashTrack(audio, signal, meter, (f) => meter.draw(false, {fraction: Math.min(0.999, f)}), writer);
    meter.draw(true, {fraction: 1});
    return audioResult(sink, writer, mpd.duration);
  }
  const label = video.height ? ` · ${video.height}p` : "";
  await update(job, {message: `DASH${label}${audio ? " · 视频 + 音轨" : " · 仅视频"}`, expectedDuration: mpd.duration}, false);
  // Audio is small and read first; its share of the progress bar is small too.
  const audioShare = audio ? 0.15 : 0;
  const draw = (base, share) => (fraction) => meter.draw(false, {fraction: Math.min(0.999, base + share * fraction)});

  const sink = new Sink();
  let init;
  if (audio) {
    let audioInit = null;
    const audioFragments = [];
    await readDashTrack(audio, signal, meter, draw(0, audioShare), {
      onInit: (bytes) => { audioInit = bytes; },
      onFragment: (fragment) => audioFragments.push(fragment),
    });
    if (!audioInit || !audioFragments.length) throw new Error("音轨没有可用的数据。");
    const writer = interleaver(sink, audioFragments, audioInit);
    let videoInit = null;
    await readDashTrack(video, signal, meter, draw(audioShare, 1 - audioShare), {
      onInit: (bytes) => { videoInit = bytes; },
      onFragment: (fragment) => writer.video(fragment, videoInit),
    });
    init = writer.finish();
  } else {
    // Video only: copy fragments, renumbered, without per-file indexes.
    const writer = soloWriter(sink);
    await readDashTrack(video, signal, meter, draw(0, 1), writer);
    init = writer.init();
    if (!init) throw new Error("视频轨没有可用的数据。");
  }
  meter.draw(true, {fraction: 1});
  MP4.setDuration(init, mpd.duration);
  return {blob: sink.blob(init, "video/mp4"), ext: ".mp4", duration: mpd.duration, verify: true};
}

// ---- single file --------------------------------------------------------

function fileResult(job, sink, type, url) {
  let ext = ".mp4";
  const path = (() => { try { return new URL(url).pathname.toLowerCase(); } catch { return ""; } })();
  const known = path.match(/\.(mp4|webm|mov|m4v|flv|mkv|mp3|m4a)$/);
  if (known) ext = "." + known[1];
  else if (type.includes("webm")) ext = ".webm";
  return {blob: sink.blob(null, type || "video/mp4"), ext, duration: job.expectedDuration,
    verify: /^video\/(mp4|webm)/.test(type || "video/mp4")};
}

async function downloadFile(job, signal) {
  const meter = new Meter(job);
  await update(job, {message: "下载文件"}, false);
  const response = await fetch(job.url, {signal, credentials: "include", cache: "no-store"});
  if (response.status === 403 || response.status === 567) {
    // Some video servers only answer byte-range requests (as their players send).
    response.body?.cancel().catch(() => {});
    return downloadFileRanged(job, signal, meter, response.status);
  }
  if (!response.ok) throw new Error(`服务器返回 HTTP ${response.status}。地址可能已过期，请刷新视频页面后重试。`);
  const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (type.startsWith("text/html")) throw new Error("地址返回的是网页而不是视频，可能已过期。");
  const length = Number(response.headers.get("content-length")) || 0;
  const sink = new Sink();
  const reader = response.body.getReader();
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    sink.push(value);
    meter.add(value.length);
    if (length) job.progress = {...job.progress, fraction: sink.size / length};
  }
  if (length && sink.size !== length) throw new Error("文件没有完整下载，已停止以避免保存残缺视频。");
  meter.draw(true, {fraction: 1});
  return fileResult(job, sink, type, response.url);
}

async function downloadFileRanged(job, signal, meter, plainStatus) {
  let track;
  try {
    track = await openRanged([job.url, ...(job.backupUrls || [])], signal, meter, await rangeChunkSize());
  } catch {
    throw new Error(`服务器返回 HTTP ${plainStatus}，按字节范围读取也被拒绝。地址可能已过期，请刷新视频页面后重试。`);
  }
  const sink = new Sink();
  sink.push(track.first);
  const type = track.type.split(";")[0].trim().toLowerCase();
  for await (const bytes of rangedRest(track, signal, meter)) {
    sink.push(bytes);
    meter.draw(false, {fraction: Math.min(0.999, sink.size / track.total)});
  }
  if (sink.size !== track.total) throw new Error("文件没有完整下载，已停止以避免保存残缺视频。");
  meter.draw(true, {fraction: 1});
  return fileResult(job, sink, type, track.url);
}

// ---- verification and saving -------------------------------------------

// Stand-in for the ffprobe check: let the browser's own demuxer read the file.
function mediaDuration(blob) {
  return new Promise((resolve) => {
    const video = document.createElement("video");
    const url = URL.createObjectURL(blob);
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 20000);
    video.preload = "metadata";
    video.muted = true;
    video.onerror = () => finish(null);
    video.onloadedmetadata = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) finish(video.duration);
      else {
        video.ondurationchange = () => Number.isFinite(video.duration) && finish(video.duration);
        video.currentTime = 1e9;
      }
    };
    video.src = url;
  });
}

function safeName(title, fallback) {
  const cleaned = String(title || "").replace(/[\u0000-\u001f\u007f\\/:*?"<>|#]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 80);
  return cleaned || fallback;
}

function waitForDownload(id) {
  return new Promise((resolve, reject) => {
    const listener = async (delta) => {
      if (delta.id !== id || !delta.state) return;
      if (delta.state.current === "complete") {
        chrome.downloads.onChanged.removeListener(listener);
        const [item] = await chrome.downloads.search({id});
        resolve(item);
      } else if (delta.state.current === "interrupted") {
        chrome.downloads.onChanged.removeListener(listener);
        reject(new Error("浏览器保存文件时中断：" + (delta.error?.current || "未知原因")));
      }
    };
    chrome.downloads.onChanged.addListener(listener);
  });
}

async function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  try {
    const id = await chrome.downloads.download({url, filename: "拾流/" + filename, conflictAction: "uniquify", saveAs: false});
    const item = await waitForDownload(id);
    return {id, filename: item.filename};
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}

// ---- queue --------------------------------------------------------------

async function runJob(job) {
  const controller = new AbortController();
  controllers.set(job.id, controller);
  await update(job, {status: "running", message: "准备", error: "", progress: {fraction: 0}});
  badge(job, "0%");
  try {
    await applyHeaderRule(job);
    const run = {hls: downloadHls, split: downloadSplit, dash: downloadDash}[job.kind] || downloadFile;
    const result = await run(job, controller.signal);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
    const filename = safeName(job.title, `video_${hostOf(job.pageUrl) || "web"}_${stamp}`) + result.ext;
    if (result.verify) {
      await update(job, {message: "校验视频"}, false);
      const actual = await mediaDuration(result.blob);
      const expected = result.duration || 0;
      if (actual === null) {
        held.set(job.id, {blob: result.blob, filename});
        throw new Error("浏览器无法读取生成的视频文件，已暂停保存。可以点“仍然保存”自行检查。");
      }
      if (expected && Math.abs(actual - expected) > Math.max(2, expected * 0.01)) {
        held.set(job.id, {blob: result.blob, filename});
        throw new Error(`视频时长 ${actual.toFixed(1)} 秒，与清单的 ${expected.toFixed(1)} 秒不一致，已暂停保存以避免缺段。`);
      }
    }
    await update(job, {message: "保存文件"}, false);
    const saved = await saveBlob(result.blob, filename);
    await update(job, {status: "done", output: saved.filename, downloadId: saved.id, message: result.note || "", size: result.blob.size});
    badge(job, "✓", "#1f7a5c");
    badgeDone(job, 8000);
    notify(job, true, `已保存：${saved.filename.split(/[\\/]/).pop()}（点击打开所在文件夹）`);
  } catch (error) {
    if (controller.signal.aborted) {
      await update(job, {status: "cancelled", message: "已取消"});
      badgeDone(job, 0);
    } else {
      await update(job, {status: "failed", error: error.message || String(error)});
      badge(job, "!", "#b4232c");
      badgeDone(job, 8000);
      notify(job, false, error.message || String(error));
    }
  } finally {
    controllers.delete(job.id);
    wholeFiles.clear();
    await clearHeaderRule();
  }
}

async function pump() {
  if (running) return;
  const next = [...jobs.values()].filter((job) => job.status === "queued").sort((a, b) => a.created - b.created)[0];
  if (!next) return;
  running = true;
  try { await runJob(next); } finally { running = false; }
  pump();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "session") return;
  for (const [key, change] of Object.entries(changes)) {
    if (!key.startsWith("job:") || !change.newValue) continue;
    const id = key.slice(4);
    if (!jobs.has(id)) jobs.set(id, change.newValue);
  }
  render();
  pump();
});

(async () => {
  const all = await chrome.storage.session.get(null);
  for (const [key, job] of Object.entries(all)) {
    if (!key.startsWith("job:")) continue;
    // A job that was running when this page closed cannot resume mid-way.
    if (job.status === "running") { job.status = "interrupted"; job.message = "下载页被关闭或刷新，任务已中断。"; await persist(job); }
    jobs.set(job.id, job);
  }
  render();
  pump();
})();
