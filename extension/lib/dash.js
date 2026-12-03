// DASH (MPD) parsing for on-demand streams. Needs DOMParser (extension pages).
//
// Adapted from Open Video Downloader's lib/dash.js
// (https://github.com/cdnewl/OpenVideoDownloader, MIT, © 2026 Open Video
// Downloader contributors). Changes here: SegmentList entries that are only
// byte ranges (mediaRange) of the BaseURL, Initialization@range, templates
// inherited attribute by attribute, SegmentTimeline r="-1", explicit refusal of
// live / multi-Period / DRM manifests, and track choice for merging into MP4.
// Exports on globalThis.ShiliuDASH.
(() => {
  "use strict";

  const kids = (element, name) => (element ? [...element.children].filter((c) => c.localName === name) : []);
  const kid = (element, name) => kids(element, name)[0] || null;
  const resolve = (relative, base) => { try { return new URL(relative, base).href; } catch { return null; } };

  function baseOf(element, parent) {
    const text = kid(element, "BaseURL")?.textContent?.trim();
    return text ? resolve(text, parent) : parent;
  }

  // ISO 8601 duration, e.g. PT1M30.5S -> 90.5 (null when absent or malformed).
  function parseDuration(value) {
    if (!value) return null;
    const m = /^P(?:([\d.]+)D)?(?:T(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?)?$/.exec(value.trim());
    if (!m || !m.slice(1).some(Boolean)) return null;
    return (+(m[1] || 0)) * 86400 + (+(m[2] || 0)) * 3600 + (+(m[3] || 0)) * 60 + +(m[4] || 0);
  }

  // "100-199" -> {start: 100, end: 199}
  function parseRange(value) {
    const m = /^(\d+)-(\d+)$/.exec(String(value || "").trim());
    return m ? {start: Number(m[1]), end: Number(m[2])} : null;
  }

  // $RepresentationID$, $Bandwidth$, $Number$, $Time$, with %0Nd widths and $$.
  function expandTemplate(template, vars) {
    return String(template).replace(/\$([A-Za-z]+)(%0(\d+)d)?\$|\$\$/g, (all, name, format, width) => {
      if (all === "$$") return "$";
      if (vars[name] === undefined) return all;
      const value = String(vars[name]);
      return format ? value.padStart(Number(width), "0") : value;
    });
  }

  // Only attributes that are present, so a Representation-level template
  // refines (instead of blanking) the AdaptationSet-level one.
  function readTemplate(element) {
    if (!element) return {};
    const out = {};
    for (const name of ["media", "initialization"]) {
      if (element.hasAttribute(name)) out[name] = element.getAttribute(name);
    }
    for (const name of ["duration", "timescale", "startNumber"]) {
      if (element.hasAttribute(name)) out[name] = Number(element.getAttribute(name));
    }
    const timeline = kid(element, "SegmentTimeline");
    if (timeline) {
      out.timeline = kids(timeline, "S").map((s) => ({
        t: s.hasAttribute("t") ? Number(s.getAttribute("t")) : undefined,
        d: Number(s.getAttribute("d")) || 0,
        r: s.hasAttribute("r") ? Number(s.getAttribute("r")) : 0,
      }));
    }
    return out;
  }

  function templateSegments(template, vars, base, periodSeconds) {
    const timescale = template.timescale || 1;
    const startNumber = template.startNumber ?? 1;
    const end = periodSeconds ? periodSeconds * timescale : Infinity;
    const segments = [];
    if (template.timeline) {
      let number = startNumber;
      let time = 0;
      for (const s of template.timeline) {
        if (s.t !== undefined) time = s.t;
        if (!s.d) continue;
        // r = -1: repeat until the end of the Period.
        const repeat = s.r < 0 ? Math.max(0, Math.ceil((end - time) / s.d) - 1) : s.r;
        if (!Number.isFinite(repeat)) throw new Error("MPD 的分段时间线没有结束时间。");
        for (let i = 0; i <= repeat; i++) {
          segments.push({url: resolve(expandTemplate(template.media, {...vars, Number: number, Time: time}), base), range: null});
          number++;
          time += s.d;
        }
      }
    } else if (template.duration) {
      if (!periodSeconds) throw new Error("MPD 没有写总时长，无法计算分段数量。");
      const count = Math.max(1, Math.ceil(periodSeconds * timescale / template.duration - 1e-9));
      for (let i = 0; i < count; i++) {
        segments.push({url: resolve(expandTemplate(template.media, {...vars, Number: startNumber + i, Time: i * template.duration}), base), range: null});
      }
    }
    return segments;
  }

  function contentTypeOf(mime) {
    if (/^video\//i.test(mime || "")) return "video";
    if (/^audio\//i.test(mime || "")) return "audio";
    return "";
  }

  function readRepresentation(rep, base, adaptation, context) {
    const mimeType = rep.getAttribute("mimeType") || adaptation.mimeType;
    const info = {
      id: rep.getAttribute("id") || "",
      bandwidth: Number(rep.getAttribute("bandwidth")) || 0,
      width: Number(rep.getAttribute("width")) || 0,
      height: Number(rep.getAttribute("height")) || 0,
      codecs: rep.getAttribute("codecs") || adaptation.codecs,
      mimeType,
      contentType: contentTypeOf(mimeType) || adaptation.contentType,
      drm: adaptation.drm || kids(rep, "ContentProtection").length > 0,
      init: null,
      segments: [],
      file: null,
    };
    const vars = {RepresentationID: info.id, Bandwidth: info.bandwidth};

    const list = kid(rep, "SegmentList") || adaptation.segmentList;
    if (list) {
      // Entries may name their own files, or be byte ranges of the BaseURL file.
      const init = kid(list, "Initialization");
      if (init) {
        info.init = {
          url: init.hasAttribute("sourceURL") ? resolve(init.getAttribute("sourceURL"), base) : base,
          range: parseRange(init.getAttribute("range")),
        };
      }
      for (const entry of kids(list, "SegmentURL")) {
        const url = entry.hasAttribute("media") ? resolve(entry.getAttribute("media"), base) : base;
        info.segments.push({url, range: parseRange(entry.getAttribute("mediaRange"))});
      }
      return info;
    }

    const template = {...context.periodTemplate, ...adaptation.template, ...readTemplate(kid(rep, "SegmentTemplate"))};
    if (template.media) {
      if (template.initialization) info.init = {url: resolve(expandTemplate(template.initialization, vars), base), range: null};
      info.segments = templateSegments(template, vars, base, context.periodSeconds);
      return info;
    }

    // SegmentBase, or a bare BaseURL: one fragmented MP4 file for the whole track.
    if (base && base !== context.manifestUrl) info.file = base;
    return info;
  }

  function parseMPD(text, manifestUrl) {
    const doc = new DOMParser().parseFromString(text, "application/xml");
    if (doc.getElementsByTagName("parsererror").length) throw new Error("MPD 清单格式错误。");
    const mpd = doc.documentElement;
    if (!mpd || mpd.localName !== "MPD") throw new Error("地址返回的不是 MPD 清单，可能已过期。");
    const live = (mpd.getAttribute("type") || "static") === "dynamic";
    const periods = kids(mpd, "Period");
    const totalSeconds = parseDuration(mpd.getAttribute("mediaPresentationDuration"));
    const mpdBase = baseOf(mpd, manifestUrl);
    const result = {live, periods: periods.length, duration: totalSeconds || 0, adaptations: []};
    if (!periods.length) return result;
    const period = periods[0];
    const periodSeconds = parseDuration(period.getAttribute("duration")) ?? totalSeconds ?? 0;
    if (!result.duration) result.duration = periodSeconds;
    const periodBase = baseOf(period, mpdBase);
    const context = {manifestUrl, periodSeconds, periodTemplate: readTemplate(kid(period, "SegmentTemplate"))};
    for (const set of kids(period, "AdaptationSet")) {
      const setBase = baseOf(set, periodBase);
      const firstRep = kid(set, "Representation");
      const mimeType = set.getAttribute("mimeType") || "";
      const adaptation = {
        mimeType,
        codecs: set.getAttribute("codecs") || "",
        contentType: set.getAttribute("contentType") || contentTypeOf(mimeType) || contentTypeOf(firstRep?.getAttribute("mimeType")),
        drm: kids(set, "ContentProtection").length > 0,
        template: readTemplate(kid(set, "SegmentTemplate")),
        segmentList: kid(set, "SegmentList"),
      };
      const representations = kids(set, "Representation")
        .map((rep) => readRepresentation(rep, baseOf(rep, setBase), adaptation, context))
        .filter((rep) => rep.segments.length || rep.file);
      if (representations.length) result.adaptations.push({contentType: adaptation.contentType, representations});
    }
    return result;
  }

  // H.264 first: it plays everywhere; then HEVC, AV1, others.
  const codecRank = (codecs) => (/^avc/i.test(codecs) ? 0 : /^(hev1|hvc1)/i.test(codecs) ? 1 : /^av01/i.test(codecs) ? 2 : 3);
  const isMp4 = (rep) => /mp4/i.test(rep.mimeType || "") || /^(avc|hev1|hvc1|av01|mp4a|ec-3|ac-3)/i.test(rep.codecs || "");

  function playableTracks(mpd) {
    const all = mpd.adaptations.flatMap((a) => a.representations.map((rep) => ({...rep, contentType: rep.contentType || a.contentType})));
    const videos = all.filter((rep) => rep.contentType === "video" && !rep.drm && isMp4(rep))
      .sort((a, b) => (b.height - a.height) || (codecRank(a.codecs) - codecRank(b.codecs)) || (b.bandwidth - a.bandwidth));
    const audio = all.filter((rep) => rep.contentType === "audio" && !rep.drm && isMp4(rep))
      .sort((a, b) => (/^mp4a/i.test(b.codecs) - /^mp4a/i.test(a.codecs)) || (b.bandwidth - a.bandwidth))[0] || null;
    return {all, videos, audio};
  }

  // One menu entry per height (its preferred codec), and whether audio alone can be saved.
  function qualityOptions(mpd) {
    if (mpd.live || mpd.periods > 1) return {variants: [], audio: false};
    const {videos, audio} = playableTracks(mpd);
    const variants = [];
    for (const rep of videos) {
      if (variants.some((v) => v.height === rep.height)) continue;
      variants.push({key: `h${rep.height}`, label: rep.height ? `${rep.height}p` : "视频", height: rep.height, bitrate: rep.bandwidth});
    }
    return {variants: variants.length > 1 ? variants : [], audio: Boolean(audio)};
  }

  // Best video (height, codec, bandwidth) and best audio for one merged MP4.
  // `choice`: {height, bandwidth} picks that version; {audioOnly: true} only the audio.
  function pickTracks(mpd, choice = null) {
    if (mpd.live) throw new Error("这是直播的 MPD 清单，扩展只处理已录制完成的视频。");
    if (mpd.periods > 1) throw new Error("这个 MPD 由多个片段（Period）组成，扩展暂不支持。可以交给电脑上的拾流。");
    const all = mpd.adaptations.flatMap((a) => a.representations.map((rep) => ({...rep, contentType: rep.contentType || a.contentType})));
    const videos = all.filter((rep) => rep.contentType === "video");
    if (!videos.length) throw new Error("MPD 清单里没有视频轨。");
    const playable = videos.filter((rep) => !rep.drm);
    if (!playable.length) throw new Error("这个视频受 DRM 版权保护，无法下载。");
    const mp4 = playable.filter(isMp4);
    if (!mp4.length) throw new Error("这个 MPD 只有 WebM 等格式，扩展暂时只能合并 MP4。可以交给电脑上的拾流。");
    const {audio} = playableTracks(mpd);
    if (choice?.audioOnly) {
      if (!audio) throw new Error("这个 MPD 没有单独的音轨，无法只下载音频。");
      return {video: null, audio};
    }
    const sorted = mp4.sort((a, b) => (b.height - a.height) || (codecRank(a.codecs) - codecRank(b.codecs)) || (b.bandwidth - a.bandwidth));
    const video = (choice?.height && (sorted.find((rep) => rep.height === choice.height) ||
      sorted.find((rep) => rep.height && rep.height <= choice.height))) || sorted[0];
    return {video, audio};
  }

  globalThis.ShiliuDASH = {parseMPD, pickTracks, qualityOptions, parseDuration, expandTemplate, parseRange};
})();
