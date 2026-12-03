// Minimal MP4 box editing: fragmented output (mux.js or fMP4 HLS) carries an
// "unknown" duration in its init segment; write the playlist's real duration
// so players show length and seek bar correctly.
(() => {
  "use strict";
  const UNKNOWN32 = 0xffffffff;

  function boxes(view, start, end) {
    const found = [];
    let offset = start;
    while (offset + 8 <= end) {
      let size = view.getUint32(offset);
      const type = String.fromCharCode(view.getUint8(offset + 4), view.getUint8(offset + 5),
        view.getUint8(offset + 6), view.getUint8(offset + 7));
      let header = 8;
      if (size === 1) {
        if (offset + 16 > end) break;
        size = Number(view.getBigUint64(offset + 8));
        header = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < header || offset + size > end) break;
      found.push({type, start: offset, body: offset + header, end: offset + size});
      offset += size;
    }
    return found;
  }

  function child(view, box, type) {
    return boxes(view, box.body, box.end).find((item) => item.type === type);
  }

  // Field offsets after the version/flags word, per ISO/IEC 14496-12.
  function patchDuration(view, box, timescaleOffset, durationOffset, seconds, timescale) {
    const version = view.getUint8(box.body);
    const base = box.body + 4;
    const scale = timescale ?? view.getUint32(base + timescaleOffset[version]);
    if (!scale) return scale;
    const at = base + durationOffset[version];
    const value = Math.round(seconds * scale);
    if (version === 1) {
      const current = view.getBigUint64(at);
      if (current === 0n || current === 0xffffffffffffffffn) view.setBigUint64(at, BigInt(value));
    } else {
      const current = view.getUint32(at);
      if ((current === 0 || current === UNKNOWN32) && value < UNKNOWN32) view.setUint32(at, value);
    }
    return scale;
  }

  function setDuration(bytes, seconds) {
    if (!(seconds > 0)) return false;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const moov = boxes(view, 0, bytes.byteLength).find((box) => box.type === "moov");
    if (!moov) return false;
    const mvhd = child(view, moov, "mvhd");
    if (!mvhd) return false;
    // mvhd: v0 ctime4 mtime4 timescale4 duration4; v1 ctime8 mtime8 timescale4 duration8
    const movieScale = patchDuration(view, mvhd, [8, 16], [12, 20], seconds);
    for (const trak of boxes(view, moov.body, moov.end).filter((box) => box.type === "trak")) {
      const tkhd = child(view, trak, "tkhd");
      // tkhd: v0 ctime4 mtime4 track4 reserved4 duration4; v1 8/8/4/4/8 — uses movie timescale
      if (tkhd && movieScale) patchDuration(view, tkhd, [0, 0], [16, 24], seconds, movieScale);
      const mdia = child(view, trak, "mdia");
      const mdhd = mdia && child(view, mdia, "mdhd");
      if (mdhd) patchDuration(view, mdhd, [8, 16], [12, 20], seconds);
    }
    return true;
  }

  // ---- merging a separate video track and audio track (fragmented MP4) ----
  // Replaces `ffmpeg -i video -i audio -map 0:v -map 1:a -c copy` from
  // site_handlers/playerrecord.py for fMP4 input (native CMAF segments, or
  // mux.js output for TS segments).

  const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const slice = (bytes, box) => bytes.slice(box.start, box.end);

  function makeBox(type, parts) {
    const size = 8 + parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(size);
    viewOf(out).setUint32(0, size);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    let offset = 8;
    for (const part of parts) { out.set(part, offset); offset += part.length; }
    return out;
  }

  // Depth-first search for boxes of a type inside a standalone box copy.
  function find(bytes, path) {
    const view = viewOf(bytes);
    let level = boxes(view, 0, bytes.length).filter((box) => box.type === path[0]);
    for (const type of path.slice(1)) {
      level = level.flatMap((box) => boxes(view, box.body, box.end)).filter((box) => box.type === type);
    }
    return level;
  }

  // Handler type of each track in an init segment: "vide", "soun", ...
  function trackKinds(init) {
    return find(init, ["moov", "trak", "mdia", "hdlr"])
      .map((box) => String.fromCharCode(...init.subarray(box.body + 8, box.body + 12)));
  }

  function trackIdOffset(view, tkhd) {
    return tkhd.body + 4 + (view.getUint8(tkhd.body) === 1 ? 16 : 8);
  }

  function parseInit(bytes) {
    const view = viewOf(bytes);
    const top = boxes(view, 0, bytes.length);
    const moov = top.find((box) => box.type === "moov");
    if (!moov) throw new Error("视频头信息缺少 moov。");
    const result = {ftyp: null, mvhd: null, traks: [], trexs: [], others: [], ids: [], timescale: 0};
    const ftyp = top.find((box) => box.type === "ftyp");
    if (ftyp) result.ftyp = slice(bytes, ftyp);
    for (const box of boxes(view, moov.body, moov.end)) {
      if (box.type === "mvhd") {
        result.mvhd = slice(bytes, box);
        result.timescale = view.getUint32(box.body + 4 + (view.getUint8(box.body) === 1 ? 16 : 8));
      } else if (box.type === "trak") {
        const trak = slice(bytes, box);
        const [tkhd] = find(trak, ["trak", "tkhd"]);
        if (!tkhd) throw new Error("轨道缺少 tkhd。");
        result.ids.push(viewOf(trak).getUint32(trackIdOffset(viewOf(trak), tkhd)));
        result.traks.push(trak);
      } else if (box.type === "mvex") {
        for (const child of boxes(view, box.body, box.end)) {
          if (child.type === "trex") result.trexs.push(slice(bytes, child));
        }
      } else {
        result.others.push(slice(bytes, box));
      }
    }
    if (!result.mvhd || !result.traks.length || !result.trexs.length) throw new Error("视频头信息不是分片 MP4。");
    return result;
  }

  function mergeInit(videoInit, audioInit) {
    const video = parseInit(videoInit);
    const audio = parseInit(audioInit);
    let next = Math.max(...video.ids) + 1;
    const audioMap = new Map();
    for (const id of audio.ids) audioMap.set(id, next++);
    const traks = audio.traks.map((trak, index) => {
      const view = viewOf(trak);
      const [tkhd] = find(trak, ["trak", "tkhd"]);
      view.setUint32(trackIdOffset(view, tkhd), audioMap.get(audio.ids[index]));
      // Edit lists are in movie timescale units: convert to the video's movie timescale.
      if (audio.timescale && video.timescale && audio.timescale !== video.timescale) {
        for (const elst of find(trak, ["trak", "edts", "elst"])) {
          const version = view.getUint8(elst.body);
          const count = view.getUint32(elst.body + 4);
          const step = version === 1 ? 20 : 12;
          for (let i = 0, at = elst.body + 8; i < count && at + step <= elst.end; i++, at += step) {
            if (version === 1) {
              view.setBigUint64(at, BigInt(Math.round(Number(view.getBigUint64(at)) * video.timescale / audio.timescale)));
            } else {
              view.setUint32(at, Math.round(view.getUint32(at) * video.timescale / audio.timescale));
            }
          }
        }
      }
      return trak;
    });
    const trexs = audio.trexs.map((trex) => {
      const view = viewOf(trex);
      const id = view.getUint32(12);
      view.setUint32(12, audioMap.get(id) ?? audioMap.values().next().value);
      return trex;
    });
    const mvhd = video.mvhd.slice();
    const mvhdView = viewOf(mvhd);
    // next_track_ID is the last field: after version/flags, times, rate, volume,
    // reserved, matrix and pre_defined. v0 box: 108 bytes; v1 (64-bit times): 120.
    mvhdView.setUint32(8 + (mvhdView.getUint8(8) === 1 ? 108 : 96), next);
    const moov = makeBox("moov", [mvhd, ...video.traks, ...traks, makeBox("mvex", [...video.trexs, ...trexs]), ...video.others]);
    const init = video.ftyp ? new Uint8Array(video.ftyp.length + moov.length) : moov;
    if (video.ftyp) { init.set(video.ftyp, 0); init.set(moov, video.ftyp.length); }
    return {init, audioMap};
  }

  // Copy one media segment's fragments into the merged file: renumber the
  // track and sequence, keep data offsets valid, drop per-file indexes.
  const SKIP = new Set(["styp", "sidx", "ssix", "prft"]);
  function rewriteFragment(bytes, {trackMap = null, sequence, outOffset, sourceOffset = 0}) {
    const view = viewOf(bytes);
    const parts = [];
    let position = outOffset;
    for (const box of boxes(view, 0, bytes.length)) {
      if (SKIP.has(box.type)) continue;
      let part = slice(bytes, box);
      if (box.type === "moof") {
        const copy = viewOf(part);
        const [mfhd] = find(part, ["moof", "mfhd"]);
        if (mfhd) copy.setUint32(mfhd.body + 4, sequence.next++);
        for (const tfhd of find(part, ["moof", "traf", "tfhd"])) {
          const flags = copy.getUint32(tfhd.body) & 0xffffff;
          const id = copy.getUint32(tfhd.body + 4);
          if (trackMap && trackMap.has(id)) copy.setUint32(tfhd.body + 4, trackMap.get(id));
          if (flags & 0x1) {
            // Absolute base offset into the source file: move it to the new file position.
            const base = copy.getBigUint64(tfhd.body + 8);
            copy.setBigUint64(tfhd.body + 8, BigInt(position) + (base - BigInt(sourceOffset + box.start)));
          }
        }
      }
      parts.push(part);
      position += part.length;
    }
    return {parts, size: position - outOffset};
  }

  // ---- splitting one fragmented MP4 file (a DASH .m4s) while it downloads ----

  function trackTimescales(init) {
    const scales = new Map();
    for (const trak of find(init, ["moov", "trak"])) {
      const bytes = slice(init, trak);
      const view = viewOf(bytes);
      const [tkhd] = find(bytes, ["trak", "tkhd"]);
      const [mdhd] = find(bytes, ["trak", "mdia", "mdhd"]);
      if (!tkhd || !mdhd) continue;
      scales.set(view.getUint32(trackIdOffset(view, tkhd)),
        view.getUint32(mdhd.body + 4 + (view.getUint8(mdhd.body) === 1 ? 16 : 8)));
    }
    return scales;
  }

  // Start time (seconds) of a moof from its first traf's tfdt.
  function fragmentStart(moof, scales) {
    const view = viewOf(moof);
    for (const traf of find(moof, ["moof", "traf"])) {
      const [tfhd] = boxes(view, traf.body, traf.end).filter((box) => box.type === "tfhd");
      const [tfdt] = boxes(view, traf.body, traf.end).filter((box) => box.type === "tfdt");
      if (!tfhd || !tfdt) continue;
      const scale = scales.get(view.getUint32(tfhd.body + 4));
      const time = view.getUint8(tfdt.body) === 1 ? Number(view.getBigUint64(tfdt.body + 4)) : view.getUint32(tfdt.body + 4);
      if (scale) return time / scale;
    }
    return null;
  }

  // feed() chunks as they arrive; calls onInit(ftyp+moov) once, then
  // onFragment({start, bytes: moof+mdat, source: file offset of the moof}).
  class FragmentReader {
    constructor({onInit, onFragment}) {
      this.onInit = onInit;
      this.onFragment = onFragment;
      this.chunks = [];
      this.buffered = 0;
      this.position = 0; // file offset of the first buffered byte
      this.initParts = [];
      this.scales = null;
      this.moof = null;
      this.lastStart = 0;
    }

    feed(chunk) {
      this.chunks.push(chunk);
      this.buffered += chunk.length;
      for (;;) {
        const header = this.peek(16);
        if (!header || header.length < 8) return;
        const view = viewOf(header);
        let size = view.getUint32(0);
        if (size === 1) {
          if (header.length < 16) return;
          size = Number(view.getBigUint64(8));
        }
        if (size === 0) return; // runs to the end of the file: handled in end()
        if (size < 8) throw new Error("视频文件结构异常。");
        if (this.buffered < size) return;
        const type = String.fromCharCode(...header.subarray(4, 8));
        const offset = this.position;
        this.box(type, this.take(size), offset);
      }
    }

    // The next bytes come from another file (a separate DASH segment) that
    // starts at `offset` within its own source; keeps fragment offsets right.
    startFile(offset = 0) {
      if (this.buffered) throw new Error("上一个分段没有完整下载。");
      this.position = offset;
    }

    end() {
      if (this.buffered) {
        const header = this.peek(8);
        if (header && viewOf(header).getUint32(0) === 0) {
          const offset = this.position;
          const rest = this.take(this.buffered);
          viewOf(rest).setUint32(0, rest.length);
          this.box(String.fromCharCode(...rest.subarray(4, 8)), rest, offset);
        } else {
          throw new Error("视频文件没有完整下载。");
        }
      }
      if (!this.scales) throw new Error("文件里没有找到视频头信息。");
    }

    box(type, bytes, offset) {
      if (type === "moof") {
        if (!this.scales) {
          const init = concat(this.initParts);
          if (!find(init, ["moov"]).length) throw new Error("文件里没有找到视频头信息。");
          this.scales = trackTimescales(init);
          this.initParts = null;
          this.onInit(init);
        }
        this.moof = {bytes, offset};
      } else if (type === "mdat" && this.moof) {
        const start = fragmentStart(this.moof.bytes, this.scales);
        if (start !== null) this.lastStart = start;
        this.onFragment({start: start ?? this.lastStart, bytes: concat([this.moof.bytes, bytes]), source: this.moof.offset});
        this.moof = null;
      } else if (!this.scales && (type === "ftyp" || type === "moov")) {
        this.initParts.push(bytes);
      }
      // sidx, styp, free and similar indexes are dropped.
    }

    peek(count) {
      if (!this.buffered) return null;
      if (this.chunks[0].length >= Math.min(count, this.buffered)) return this.chunks[0].subarray(0, Math.min(count, this.chunks[0].length));
      return this.copy(Math.min(count, this.buffered), false);
    }

    take(count) {
      const out = this.copy(count, true);
      this.position += count;
      return out;
    }

    copy(count, consume) {
      const out = new Uint8Array(count);
      let filled = 0;
      let index = 0;
      while (filled < count) {
        const chunk = this.chunks[index];
        const part = chunk.subarray(0, Math.min(chunk.length, count - filled));
        out.set(part, filled);
        filled += part.length;
        if (consume) {
          if (part.length === chunk.length) this.chunks.shift();
          else { this.chunks[0] = chunk.subarray(part.length); index = 0; }
        } else {
          index++;
        }
      }
      if (consume) this.buffered -= count;
      return out;
    }
  }

  function concat(parts) {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) { out.set(part, offset); offset += part.length; }
    return out;
  }

  globalThis.ShiliuMP4 = {setDuration, boxes, mergeInit, rewriteFragment, parseInit, FragmentReader, trackTimescales, trackKinds};
})();
