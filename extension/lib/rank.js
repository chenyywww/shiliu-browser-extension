// Candidate ranking ported from site_handlers/browser.py::rank_candidates.
// Instead of raising, ambiguous situations become notes shown in the popup.
(() => {
  "use strict";
  const {pageIdentity, mediaMatchesId} = globalThis.ShiliuExtract;

  function dirname(path) {
    const index = path.lastIndexOf("/");
    return index > 0 ? path.slice(0, index) : "/";
  }
  function basename(path) {
    return path.slice(path.lastIndexOf("/") + 1);
  }

  function rankCandidates(candidates, videosByFrame, pageUrl) {
    const identity = pageIdentity(pageUrl) || {site: "generic", id: null};
    const expected = identity.id;
    const notes = [];
    const configured = new Set();
    for (const item of candidates) {
      if (item.configured || (expected && (item.videoId === expected || mediaMatchesId(item.url, expected)))) {
        configured.add(item.url);
      }
    }
    const players = [];
    for (const [frame, items] of Object.entries(videosByFrame || {})) {
      for (const video of items || []) {
        if (video.tag === "video" && video.area > 0 && video.src) players.push({frame, video});
      }
    }
    const primary = players.reduce((best, item) => (!best || item.video.area > best.video.area ? item : best), null);
    // X posters name their media id: tie captured API media to the video being watched.
    const playingMedia = new Set();
    const visibleMedia = new Set();
    for (const {video} of players) {
      if (video.mediaId) (video.paused ? visibleMedia : playingMedia).add(video.mediaId);
    }
    let associated = new Set(configured);
    if (primary) {
      for (const item of candidates) {
        if (item.frame === primary.frame || item.url === primary.video.src) associated.add(item.url);
      }
      if (!associated.size && candidates.length) {
        notes.push("发现了主播放器，但抓到的媒体都对不上它，可能只是广告。请让正片开始播放后再打开。");
      }
      if (primary.video.src.startsWith("blob:") && !candidates.some((item) => item.kind !== "file")) {
        notes.push("这个视频用分片方式（MSE）播放，扩展还没看到它的播放清单。播放一会儿后再打开，或交给电脑上的拾流。");
      }
    }
    if (identity.site === "youtube") {
      notes.push("YouTube 由电脑上的拾流下载：把鼠标移到视频上，点“交给电脑下载”。");
    }

    const byUrl = new Map(candidates.map((item) => [item.url, item]));
    const childUrls = new Set();
    for (const item of candidates) {
      const manifest = item.manifest || {};
      for (const childUrl of manifest.children || []) {
        childUrls.add(childUrl);
        const child = byUrl.get(childUrl)?.manifest || {};
        if (child.vod) {
          manifest.vod = true;
          manifest.duration = Math.max(manifest.duration || 0, child.duration || 0);
        }
      }
    }

    const groups = new Map();
    for (const original of candidates) {
      // Variant playlists are reached through their master; separate audio/subtitle tracks are no video.
      if (childUrls.has(original.url) || original.trackOnly) continue;
      const item = {...original, why: []};
      let parsed;
      try { parsed = new URL(item.url); } catch { continue; }
      let score = item.kind === "file" ? 20 : 30;
      if (configured.has(item.url)) { score += 600; item.why.push("与当前作品编号一致"); }
      if (expected && item.videoId && item.videoId !== expected) { score -= 400; item.why.push("属于页面上的其他作品"); }
      // Unvalidated literal settings get no bonus (Python only rewarded validated VOD manifests).
      if (item.mediaId && playingMedia.has(item.mediaId)) { score += 600; item.why.push("对应正在播放的视频"); }
      else if (item.mediaId && visibleMedia.has(item.mediaId)) { score += 300; item.why.push("对应页面上的视频"); }
      if (item.source === "config") item.why.push("来自网页播放器配置");
      if (associated.has(item.url)) { score += 200; item.why.push("对应主播放器"); }
      const manifest = item.manifest || {};
      if (manifest.master || basename(parsed.pathname).toLowerCase().includes("master")) score += 30;
      if (primary && primary.video.duration > 0 && manifest.valid) {
        const duration = primary.video.duration;
        if (manifest.vod) {
          if (Math.abs((manifest.duration || 0) - duration) <= Math.max(2, duration * 0.01)) {
            score += 300; item.why.push("时长与播放器一致");
          }
        } else if (!manifest.master) {
          score -= 300; item.why.push("直播或未结束的清单");
        }
      }
      for (const video of (videosByFrame || {})[item.frame] || []) {
        if (Number.isFinite(video.duration) && video.duration > 60) score += 30;
        if (video.src === item.url) { score += 100; item.why.push("正是页面上的视频地址"); }
      }
      if (item.size && item.size < 150 * 1024 && !item.duration) { score -= 200; item.why.push("文件很小，可能是预览或广告"); }
      item.score = score;
      const key = item.kind === "file"
        ? `${item.kind}|${parsed.host}|${parsed.pathname}`
        : `${item.kind}|${parsed.host}|${dirname(parsed.pathname)}`;
      const old = groups.get(key);
      if (!old || score > old.score || (score === old.score && item.order < old.order)) groups.set(key, item);
    }
    const items = [...groups.values()].sort((a, b) => (b.score - a.score) || (a.order - b.order));
    return {items, notes, identity};
  }

  globalThis.ShiliuRank = {rankCandidates};
})();
