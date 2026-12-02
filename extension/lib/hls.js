// HLS and player-config parsing ported from download_hls.py / browser.py.
// Loaded as a classic script (content script, extension pages) or as a
// side-effect module import (service worker); exports on globalThis.ShiliuHLS.
(() => {
  "use strict";

  const JS_STRING = String.raw`(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")`;
  const PACKED_SCRIPT = new RegExp(
    String.raw`\}\(\s*(` + JS_STRING + String.raw`)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(` +
    JS_STRING + String.raw`)\.split\(\s*['"]\|['"]\s*\)`, "g");
  const LINKS = /\b(?:var|let|const)\s+links\s*=\s*(\{[^{}]*\})\s*;/g;
  const SOURCE = new RegExp(String.raw`\b(?:file|src|source(?:\d+)?)\s*[:=]\s*(` + JS_STRING + ")", "gi");

  function htmlUnescape(text) {
    return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (all, code) => {
      const lower = code.toLowerCase();
      if (lower === "amp") return "&";
      if (lower === "lt") return "<";
      if (lower === "gt") return ">";
      if (lower === "quot") return '"';
      if (lower === "apos" || lower === "#39") return "'";
      const value = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
      return Number.isFinite(value) && value > 0 && value < 0x110000 ? String.fromCodePoint(value) : all;
    });
  }

  // Parse a quoted JavaScript string literal without executing any page code.
  function decodeJsString(literal) {
    const quote = literal[0];
    if ((quote !== "'" && quote !== '"') || literal[literal.length - 1] !== quote) {
      throw new Error("Expected a quoted string");
    }
    const body = literal.slice(1, -1);
    let out = "";
    for (let i = 0; i < body.length; i++) {
      const c = body[i];
      if (c !== "\\") { out += c; continue; }
      const n = body[++i];
      if (n === undefined) throw new Error("Bad escape");
      if (n === "n") out += "\n";
      else if (n === "t") out += "\t";
      else if (n === "r") out += "\r";
      else if (n === "b") out += "\b";
      else if (n === "f") out += "\f";
      else if (n === "v") out += "\v";
      else if (n === "0" && !/[0-9]/.test(body[i + 1] || "")) out += "\0";
      else if (n === "x") {
        const hex = body.slice(i + 1, i + 3);
        if (!/^[0-9a-f]{2}$/i.test(hex)) throw new Error("Bad escape");
        out += String.fromCharCode(parseInt(hex, 16)); i += 2;
      } else if (n === "u") {
        const hex = body.slice(i + 1, i + 5);
        if (!/^[0-9a-f]{4}$/i.test(hex)) throw new Error("Bad escape");
        out += String.fromCharCode(parseInt(hex, 16)); i += 4;
      } else out += n;
    }
    return htmlUnescape(out.replace(/\\\//g, "/"));
  }

  function unpackScripts(page) {
    const decoded = [];
    const digits = "0123456789abcdefghijklmnopqrstuvwxyz";
    for (const match of page.matchAll(PACKED_SCRIPT)) {
      try {
        const payload = decodeJsString(match[1]);
        const radix = Number(match[2]);
        const count = Number(match[3]);
        const words = decodeJsString(match[4]).split("|");
        if (radix < 2 || radix > 36 || count > 10000) continue;
        const encode = (number) => {
          if (number === 0) return "0";
          let result = "";
          while (number) { result = digits[number % radix] + result; number = Math.floor(number / radix); }
          return result;
        };
        const mapping = new Map();
        for (let index = 0; index < Math.min(count, words.length); index++) {
          if (words[index]) mapping.set(encode(index), words[index]);
        }
        decoded.push(payload.replace(/\b[0-9a-z]+\b/g, (token) => mapping.get(token) ?? token));
      } catch { /* not a packed script */ }
    }
    return decoded;
  }

  function absolute(location, base) {
    try { return new URL(location, base).href; } catch { return null; }
  }

  // Literal player settings (links = {...}, file: "...m3u8") from page source.
  function playerCandidates(page, pageUrl) {
    const documents = [...unpackScripts(page), htmlUnescape(page)];
    const candidates = [];
    for (const doc of documents) {
      for (const match of doc.matchAll(LINKS)) {
        let links;
        try { links = JSON.parse(match[1]); } catch { continue; }
        for (const key of ["hls4", "hls3", "hls2", "hls", "file"]) {
          if (typeof links[key] === "string" && links[key]) candidates.push(absolute(links[key], pageUrl));
        }
      }
      for (const match of doc.matchAll(SOURCE)) {
        try {
          const value = decodeJsString(match[1]);
          if (value.toLowerCase().includes(".m3u8")) candidates.push(absolute(value, pageUrl));
        } catch { /* ignore */ }
      }
    }
    return [...new Set(candidates.filter((url) => url && /^https?:/i.test(url)))];
  }

  function lines(text) {
    return String(text).replace(/^﻿/, "").split(/\r?\n/).map((line) => line.trim());
  }

  function attributes(line) {
    const result = {};
    for (const match of line.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) result[match[1]] = match[2];
    return result;
  }
  const unquote = (value) => String(value ?? "").replace(/^"|"$/g, "");

  function extinf(line) {
    const value = Number(line.split(":", 2)[1].split(",", 1)[0]);
    return Number.isFinite(value) && value >= 0 ? value : null;
  }

  function hlsMetadata(text, url) {
    if (!String(text).replace(/^[﻿ \r\n\t]+/, "").startsWith("#EXTM3U")) return {};
    const rows = lines(text);
    const master = rows.some((line) => line.startsWith("#EXT-X-STREAM-INF:"));
    const children = [];
    if (master) {
      rows.forEach((line, index) => {
        if (!line.startsWith("#EXT-X-STREAM-INF:")) return;
        const child = rows.slice(index + 1).find((part) => part && !part.startsWith("#"));
        const resolved = child && absolute(child, url);
        if (resolved) children.push(resolved);
      });
    }
    let duration = 0;
    for (const line of rows) if (line.startsWith("#EXTINF:")) duration += extinf(line) ?? 0;
    return {master, children, vod: !master && rows.includes("#EXT-X-ENDLIST"), duration, valid: true};
  }

  // Highest resolution, then bandwidth. When the variant names an audio group
  // with its own playlist (site_handlers/playerrecord.py::split_streams), also
  // return that rendition: DEFAULT=YES first, otherwise the first listed.
  function selectVariant(url, rows) {
    const groups = new Map();
    for (const line of rows) {
      if (!line.startsWith("#EXT-X-MEDIA:")) continue;
      const attr = attributes(line);
      if (unquote(attr.TYPE) !== "AUDIO" || !attr.URI) continue;
      const group = unquote(attr["GROUP-ID"]);
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push({url: absolute(unquote(attr.URI), url), preferred: unquote(attr.DEFAULT) === "YES"});
    }
    const variants = [];
    rows.forEach((line, index) => {
      if (!line.startsWith("#EXT-X-STREAM-INF:")) return;
      const attr = attributes(line);
      const [width, height] = String(attr.RESOLUTION || "0x0").split("x").map((v) => parseInt(v, 10) || 0);
      const location = rows.slice(index + 1).find((item) => item && !item.startsWith("#"));
      if (!location) return;
      const renditions = groups.get(unquote(attr.AUDIO)) || [];
      const audio = (renditions.find((item) => item.preferred) || renditions[0] || {}).url || null;
      variants.push({rank: [width * height, parseInt(attr.BANDWIDTH || "0", 10) || 0], url: absolute(location, url), width, height, audio});
    });
    variants.sort((a, b) => (b.rank[0] - a.rank[0]) || (b.rank[1] - a.rank[1]));
    return variants[0] || null;
  }

  function parseRange(value, previousEnd) {
    const [length, offset] = String(value).split("@");
    const size = parseInt(length, 10);
    const start = offset !== undefined ? parseInt(offset, 10) : previousEnd;
    if (!Number.isFinite(size) || !Number.isFinite(start)) throw new Error("分段字节范围无效。");
    return {start, end: start + size - 1};
  }

  function sequenceIv(sequence) {
    const iv = new Uint8Array(16);
    let value = BigInt(sequence);
    for (let i = 15; i >= 0 && value > 0n; i--) { iv[i] = Number(value & 0xffn); value >>= 8n; }
    return iv;
  }

  function hexIv(value) {
    const hex = value.replace(/^0x/i, "").padStart(32, "0");
    if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error("清单中的加密 IV 无效。");
    return Uint8Array.from(hex.match(/../g), (byte) => parseInt(byte, 16));
  }

  // Media playlist -> ordered segments. Extends the Python version with
  // AES-128, EXT-X-MAP (fMP4) and EXT-X-BYTERANGE.
  function mediaEntries(rows, url) {
    if (!rows.includes("#EXT-X-ENDLIST")) {
      throw new Error("这是直播或未结束的清单，扩展只处理已录制完成的视频。");
    }
    const entries = [];
    let duration = null;
    let sequence = 0;
    let key = null;
    let map = null;
    let range = null;
    const lastEnd = new Map();
    for (const line of rows) {
      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        sequence = parseInt(line.split(":", 2)[1], 10) || 0;
      } else if (line.startsWith("#EXT-X-KEY:")) {
        const attr = attributes(line);
        const method = unquote(attr.METHOD);
        if (method === "NONE") key = null;
        else if (method === "AES-128") {
          if (!attr.URI) throw new Error("加密清单缺少密钥地址。");
          key = {url: absolute(unquote(attr.URI), url), iv: attr.IV ? hexIv(unquote(attr.IV)) : null};
        } else {
          throw new Error(`扩展暂不支持 ${method || "未知"} 加密方式。`);
        }
      } else if (line.startsWith("#EXT-X-MAP:")) {
        const attr = attributes(line);
        if (!attr.URI) throw new Error("初始化分段缺少地址。");
        map = {url: absolute(unquote(attr.URI), url), range: attr.BYTERANGE ? parseRange(unquote(attr.BYTERANGE), 0) : null};
      } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
        range = line.split(":", 2)[1];
      } else if (line.startsWith("#EXTINF:")) {
        duration = extinf(line);
      } else if (line && !line.startsWith("#")) {
        if (duration === null) throw new Error("分段缺少时长信息。");
        const segmentUrl = absolute(line, url);
        let byteRange = null;
        if (range !== null) {
          byteRange = parseRange(range, lastEnd.get(segmentUrl) ?? 0);
          lastEnd.set(segmentUrl, byteRange.end + 1);
        }
        entries.push({
          url: segmentUrl, duration, range: byteRange,
          key: key && {url: key.url, iv: key.iv || sequenceIv(sequence)},
        });
        sequence += 1;
        duration = null;
        range = null;
      }
    }
    if (!entries.length) throw new Error("清单中没有视频分段。");
    return {entries, map, duration: entries.reduce((sum, item) => sum + item.duration, 0)};
  }

  // Strip any non-TS prefix (disguised PNG headers etc.), verifying 188-byte packets.
  // Short segments (a trailing sliver of audio may be 2-3 packets) are accepted
  // only when every packet is aligned and the data ends on a packet boundary.
  function cleanSegment(data) {
    const end = Math.min(65536, data.length - 188);
    for (let offset = 0; offset <= end; offset++) {
      if (data[offset] !== 0x47) continue;
      const packets = Math.floor((data.length - offset) / 188);
      if (packets < 5 && (data.length - offset) % 188) continue;
      let ok = true;
      for (let index = 1; index < Math.min(5, packets); index++) {
        if (data[offset + 188 * index] !== 0x47) { ok = false; break; }
      }
      if (!ok) continue;
      const payload = data.subarray(offset);
      if (payload.length % 188) throw new Error("分段末尾有不完整的数据包，已停止以避免输出损坏文件。");
      return {payload, removed: offset};
    }
    throw new Error("分段中未找到可识别的视频数据，可能链接已失效或格式不同。");
  }

  globalThis.ShiliuHLS = {
    decodeJsString, unpackScripts, playerCandidates, lines, attributes, hlsMetadata,
    selectVariant, mediaEntries, cleanSegment, absolute,
  };
})();
