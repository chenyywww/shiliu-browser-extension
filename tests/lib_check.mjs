// Node checks for the extension's pure-logic libraries. Run: npm test
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import vm from "node:vm";

const root = new URL("../extension/lib/", import.meta.url);
const context = vm.createContext({URL, TextDecoder, Uint8Array, DataView, BigInt, Math, Number, String, JSON, Array, Map, Set, Object});
context.globalThis = context;
for (const name of ["hls.js", "extract.js", "rank.js", "mp4.js"]) {
  vm.runInContext(readFileSync(fileURLToPath(new URL(name, root)), "utf8"), context, {filename: name});
}
const {ShiliuHLS: HLS, ShiliuExtract: Extract, ShiliuRank: Rank, ShiliuMP4: MP4} = context;
const checks = [];
const check = (name, fn) => checks.push([name, fn]);

check("decodeJsString handles escapes like ast.literal_eval", () => {
  assert.equal(HLS.decodeJsString(String.raw`'a\/b\x41中&amp;'`), "a/bA中&");
  assert.equal(HLS.decodeJsString(String.raw`"q\"uote"`), 'q"uote');
});

check("packed scripts and player settings are found", () => {
  const packed = String.raw`eval(function(p,a,c,k,e,d){return p}('0 1={"2":"/3/4.5"};',6,6,'var|links|hls2|stream|index|m3u8'.split('|'),0,{}))`;
  assert.deepEqual([...HLS.playerCandidates(packed, "https://site.test/watch/1")], ["https://site.test/stream/index.m3u8"]);
  const plain = `<script>jwplayer().setup({file: "https:\\/\\/cdn.test\\/v\\/master.m3u8?t=1&amp;e=2"})</script>`;
  assert.deepEqual([...HLS.playerCandidates(plain, "https://site.test/")], ["https://cdn.test/v/master.m3u8?t=1&e=2"]);
});

check("selectVariant picks the largest resolution and its separate audio rendition", () => {
  const rows = HLS.lines("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=500,RESOLUTION=1280x720\nhd.m3u8\n");
  const chosen = HLS.selectVariant("https://cdn.test/a/master.m3u8", rows);
  assert.equal(chosen.url, "https://cdn.test/a/hd.m3u8");
  assert.equal(chosen.height, 720);
  assert.equal(chosen.audio, null);
  const split = HLS.lines([
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="en.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="ko",DEFAULT=YES,URI="ko.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="b",DEFAULT=YES,URI="other.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="a",URI="subs.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080,AUDIO="a"', "v.m3u8"].join("\n"));
  const both = HLS.selectVariant("https://cdn.test/p/master.m3u8", split);
  assert.equal(both.url, "https://cdn.test/p/v.m3u8");
  assert.equal(both.audio, "https://cdn.test/p/ko.m3u8");
  // Audio described without its own URI is already muxed into the video playlist.
  const muxedIn = HLS.lines('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",DEFAULT=YES\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nv.m3u8');
  assert.equal(HLS.selectVariant("https://cdn.test/m.m3u8", muxedIn).audio, null);
});

check("mediaEntries: AES-128 IV from sequence, BYTERANGE continuation, MAP", () => {
  const rows = HLS.lines([
    "#EXTM3U", "#EXT-X-MEDIA-SEQUENCE:7", '#EXT-X-MAP:URI="init.mp4",BYTERANGE="100@0"',
    '#EXT-X-KEY:METHOD=AES-128,URI="k.bin"',
    "#EXTINF:2.0,", "#EXT-X-BYTERANGE:1000@100", "all.m4s",
    "#EXTINF:2.5,", "#EXT-X-BYTERANGE:500", "all.m4s",
    "#EXT-X-KEY:METHOD=NONE", "#EXTINF:1,", "plain.m4s", "#EXT-X-ENDLIST"].join("\n"));
  const plan = HLS.mediaEntries(rows, "https://cdn.test/x/media.m3u8");
  assert.equal(plan.map.url, "https://cdn.test/x/init.mp4");
  assert.deepEqual({...plan.map.range}, {start: 0, end: 99});
  assert.deepEqual({...plan.entries[0].range}, {start: 100, end: 1099});
  assert.deepEqual({...plan.entries[1].range}, {start: 1100, end: 1599});
  assert.equal(plan.entries[0].key.url, "https://cdn.test/x/k.bin");
  assert.equal(plan.entries[0].key.iv[15], 7);
  assert.equal(plan.entries[1].key.iv[15], 8);
  assert.equal(plan.entries[2].key, null);
  assert.equal(plan.duration, 5.5);
  assert.throws(() => HLS.mediaEntries(HLS.lines("#EXTM3U\n#EXTINF:1,\na.ts\n"), "https://x.test/"), /直播/);
  assert.throws(() => HLS.mediaEntries(HLS.lines('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST'), "https://x.test/"), /SAMPLE-AES/);
});

check("cleanSegment strips a disguised prefix and rejects truncated data", () => {
  const ts = new Uint8Array(188 * 6);
  for (let i = 0; i < 6; i++) ts[i * 188] = 0x47;
  const prefixed = new Uint8Array(70 + ts.length);
  prefixed.set(ts, 70);
  const {payload, removed} = HLS.cleanSegment(prefixed);
  assert.equal(removed, 70);
  assert.equal(payload.length, ts.length);
  assert.throws(() => HLS.cleanSegment(prefixed.subarray(0, prefixed.length - 5)), /不完整/);
  // A three-packet sliver (end of an audio track) is valid when it is aligned.
  const sliver = new Uint8Array(188 * 3);
  for (let i = 0; i < 3; i++) sliver[i * 188] = 0x47;
  assert.equal(HLS.cleanSegment(sliver).payload.length, 188 * 3);
  assert.throws(() => HLS.cleanSegment(sliver.subarray(0, 188 * 3 - 7)), /未找到/);
});

check("Douyin aweme JSON yields the H.264 highest bitrate with its id", () => {
  const json = JSON.stringify({aweme_detail: {aweme_id: "7300000000000000001", desc: "作品标题", video: {
    duration: 15000,
    play_addr: {url_list: ["https://v1.douyinvod.test/fallback.mp4"]},
    bit_rate: [
      {bit_rate: 2000000, is_h265: 1, play_addr: {url_list: ["https://v1.douyinvod.test/h265.mp4"]}},
      {bit_rate: 1500000, is_h265: 0, play_addr: {url_list: ["https://v1.douyinvod.test/h264_hi.mp4"]}},
      {bit_rate: 800000, is_h265: 0, play_addr: {url_list: ["https://v1.douyinvod.test/h264_lo.mp4"]}}]}}});
  const [item] = Extract.mediaFromJson(json, "https://www.douyin.com/aweme/v1/web/aweme/detail/");
  assert.equal(item.url, "https://v1.douyinvod.test/h264_hi.mp4");
  assert.equal(item.videoId, "7300000000000000001");
  assert.equal(item.title, "作品标题");
  assert.equal(item.duration, 15);
});

check("X GraphQL JSON yields the best MP4 variant tagged with the post id", () => {
  const json = JSON.stringify({data: {tweetResult: {result: {rest_id: "1800000000000000002", legacy: {
    full_text: "帖子正文", extended_entities: {media: [{id_str: "99", video_info: {duration_millis: 12345, variants: [
      {content_type: "application/x-mpegURL", url: "https://video.twimg.test/pl.m3u8"},
      {content_type: "video/mp4", bitrate: 832000, url: "https://video.twimg.test/640.mp4"},
      {content_type: "video/mp4", bitrate: 2176000, url: "https://video.twimg.test/1280.mp4"}]}}]}}}}}});
  const [item] = Extract.mediaFromJson(json, "https://x.com/i/api/graphql/abc/TweetDetail");
  assert.equal(item.url, "https://video.twimg.test/1280.mp4");
  assert.equal(item.videoId, "1800000000000000002");
  assert.equal(item.duration, 12.345);
});

check("B站 playurl JSON: top quality, H.264 first, best audio, id from the request", () => {
  const cdn = "https://upos-sz-test.bilivideo.test/";
  const json = JSON.stringify({code: 0, data: {timelength: 8000, dash: {duration: 8,
    video: [
      {id: 32, codecs: "avc1.64001F", bandwidth: 400000, height: 480, baseUrl: cdn + "v32.m4s"},
      {id: 80, codecs: "hev1.1.6.L120.90", bandwidth: 900000, height: 1080, baseUrl: cdn + "v80_hevc.m4s"},
      {id: 80, codecs: "avc1.640032", bandwidth: 1500000, height: 1080, base_url: cdn + "v80_avc.m4s",
        backup_url: [cdn + "v80_avc.m4s", "https://upos-hz-mirrorakam.akamaized.test/v80_avc.m4s", "not-a-url"]},
      {id: 80, codecs: "av01.0.08M.08", bandwidth: 800000, height: 1080, baseUrl: cdn + "v80_av1.m4s"}],
    audio: [{id: 30216, bandwidth: 67000, baseUrl: cdn + "a64.m4s"}, {id: 30280, bandwidth: 190000, baseUrl: cdn + "a192.m4s"}]}}});
  const [item] = Extract.mediaFromJson(json, "https://api.bilibili.com/x/player/wbi/playurl?avid=1&bvid=BV1xx411c7mD&cid=2");
  assert.equal(item.kind, "split");
  assert.equal(item.url, cdn + "v80_avc.m4s");
  assert.equal(item.audioUrl, cdn + "a192.m4s");
  assert.equal(item.videoId, "BV1xx411c7mD");
  assert.equal(item.duration, 8);
  assert.equal(item.quality, "1080p");
  assert.deepEqual(Array.from(item.backupUrls), ["https://upos-hz-mirrorakam.akamaized.test/v80_avc.m4s"]);
  assert.deepEqual(Array.from(item.audioBackupUrls), []);
  // Single-file delivery without DASH.
  const [old] = Extract.mediaFromJson(JSON.stringify({data: {timelength: 5000, durl: [{url: cdn + "whole.mp4", length: 5000}]}}),
    "https://www.bilibili.com/video/BV1xx411c7mD/");
  assert.deepEqual([old.kind, old.url, old.videoId, old.duration], ["file", cdn + "whole.mp4", "BV1xx411c7mD", 5]);
});

check("window.__playinfo__ is read from page source without running it", () => {
  const html = `<script>window.__playinfo__={"data":{"note":"a } brace \\" and quote","dash":{"video":[]}}}</script><script>var x = {};</script>`;
  assert.deepEqual(JSON.parse(Extract.playinfoFromHtml(html)), {data: {note: 'a } brace " and quote', dash: {video: []}}});
  assert.equal(Extract.playinfoFromHtml("<script>var a = 1;</script>"), null);
  assert.deepEqual({...Extract.pageIdentity("https://www.bilibili.com/video/BV1xx411c7mD/?p=2")}, {site: "bilibili", id: "BV1xx411c7mD"});
});

check("page identity follows the Python URL normalisation", () => {
  assert.deepEqual({...Extract.pageIdentity("https://www.douyin.com/jingxuan?modal_id=7300000000000000001")}, {site: "douyin", id: "7300000000000000001"});
  assert.deepEqual({...Extract.pageIdentity("https://www.douyin.com/video/42")}, {site: "douyin", id: "42"});
  assert.deepEqual({...Extract.pageIdentity("https://x.com/someone/status/123/video/1")}, {site: "x", id: "123"});
  assert.equal(Extract.mediaMatchesId("https://v.douyinvod.test/a.mp4?__vid=42", "42"), true);
});

check("YouTube URLs normalise like site_handlers/youtube.py", () => {
  const canonical = "https://www.youtube.com/watch?v=abcdefghijk";
  for (const url of ["https://www.youtube.com/watch?v=abcdefghijk&t=30", "https://youtu.be/abcdefghijk?si=x",
    "https://m.youtube.com/shorts/abcdefghijk", "https://www.youtube-nocookie.com/embed/abcdefghijk",
    "https://www.youtube.com/live/abcdefghijk"]) {
    assert.equal(Extract.youtubeWatchUrl(url), canonical, url);
  }
  for (const url of ["https://www.youtube.com/", "https://www.youtube.com/watch?v=short", "https://evil.test/watch?v=abcdefghijk",
    "https://www.youtube.com/@channel/videos", "not a url"]) {
    assert.equal(Extract.youtubeWatchUrl(url), null, url);
  }
});

check("ranking prefers the work on the page over other feed items", () => {
  const page = "https://www.douyin.com/jingxuan?modal_id=42";
  const {items} = Rank.rankCandidates([
    {url: "https://v.test/other.mp4", kind: "file", source: "json", videoId: "41", frame: page, order: 0},
    {url: "https://v.test/this.mp4", kind: "file", source: "json", videoId: "42", frame: page, order: 1},
  ], {}, page);
  assert.equal(items[0].url, "https://v.test/this.mp4");
  assert.ok(items[1].score < 0);
});

check("ranking folds captured variants into their master and flags live playlists", () => {
  const frame = "https://site.test/p";
  const {items} = Rank.rankCandidates([
    {url: "https://cdn.test/m/master.m3u8", kind: "hls", source: "network", frame, order: 0,
      manifest: {valid: true, master: true, children: ["https://cdn.test/m/720.m3u8"], duration: 0}},
    {url: "https://cdn.test/m/720.m3u8", kind: "hls", source: "network", frame, order: 1,
      manifest: {valid: true, vod: true, duration: 300, children: []}},
    {url: "https://ads.test/live/ad.m3u8", kind: "hls", source: "network", frame: "https://ads.test/f", order: 2,
      manifest: {valid: true, vod: false, duration: 10, children: []}},
  ], {[frame]: [{tag: "video", area: 1000, src: "blob:x", duration: 300}]}, frame);
  assert.deepEqual(Array.from(items, (i) => i.url), ["https://cdn.test/m/master.m3u8", "https://ads.test/live/ad.m3u8"]);
  assert.ok(items[0].why.includes("时长与播放器一致"));
});

check("separate audio and subtitle playlists are parts of their master, never videos", () => {
  const master = ["#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Default",DEFAULT=YES,URI="audio/track-1/audio.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en",URI="subs/en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=8340249,AUDIO="audio"', "video/video.m3u8"].join("\n");
  const meta = HLS.hlsMetadata(master, "https://cdn.test/f/master.m3u8");
  assert.deepEqual(Array.from(meta.children), ["https://cdn.test/f/video/video.m3u8"]);
  assert.deepEqual(JSON.parse(JSON.stringify(meta.tracks)), [{url: "https://cdn.test/f/audio/track-1/audio.m3u8", type: "AUDIO"},
    {url: "https://cdn.test/f/subs/en.m3u8", type: "SUBTITLES"}]);
  // Embedded player with a separate audio track: the audio playlist loads first and is as long as the video. Even
  // with the master gone from the list, the audio track is never chosen.
  const frame = "https://player.test/e/1";
  const playlist = (url, order, extra = {}) => ({url, kind: "hls", source: "network", frame, order,
    manifest: {valid: true, vod: true, duration: 2277, children: []}, ...extra});
  const {items} = Rank.rankCandidates([
    playlist("https://cdn.test/f/audio/track-1/audio.m3u8", 1, {trackOnly: "audio"}),
    playlist("https://cdn.test/f/video/video.m3u8", 2),
  ], {[frame]: [{tag: "video", area: 1000, src: "blob:x", duration: 2277}]}, frame);
  assert.deepEqual(Array.from(items, (i) => i.url), ["https://cdn.test/f/video/video.m3u8"]);
});

check("TS video detection and init track kinds (no picture-less .mp4)", () => {
  const packet = (pid, streamId) => {
    const p = new Uint8Array(188).fill(0xff);
    p.set([0x47, 0x40 | (pid >> 8), pid & 0xff, 0x10, 0, 0, 1, streamId]);
    return p;
  };
  const ts = (...packets) => { const out = new Uint8Array(packets.length * 188); packets.forEach((p, i) => out.set(p, i * 188)); return out; };
  assert.equal(HLS.tsHasVideo(ts(packet(0x101, 0xc0), packet(0x100, 0xe0))), true);
  assert.equal(HLS.tsHasVideo(ts(packet(0x101, 0xc0), packet(0x101, 0xc0))), false);
  const box = (type, ...parts) => {
    const size = 8 + parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(size);
    new DataView(out.buffer).setUint32(0, size);
    out.set([...type].map((c) => c.charCodeAt(0)), 4);
    let o = 8;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  const hdlr = (kind) => box("hdlr", new Uint8Array(8), Uint8Array.from(kind, (c) => c.charCodeAt(0)), new Uint8Array(13));
  const init = box("moov", box("trak", box("mdia", hdlr("vide"))), box("trak", box("mdia", hdlr("soun"))));
  assert.deepEqual(Array.from(MP4.trackKinds(init)), ["vide", "soun"]);
  assert.deepEqual(Array.from(MP4.trackKinds(box("moov", box("trak", box("mdia", hdlr("soun")))))), ["soun"]);
});

check("setDuration fills unknown mvhd/tkhd/mdhd durations", () => {
  const box = (type, payload) => {
    const out = new Uint8Array(8 + payload.length);
    new DataView(out.buffer).setUint32(0, out.length);
    out.set([...type].map((c) => c.charCodeAt(0)), 4);
    out.set(payload, 8);
    return out;
  };
  const full = (fields) => { // version 0 + flags, then 32-bit fields
    const out = new Uint8Array(4 + fields.length * 4);
    fields.forEach((v, i) => new DataView(out.buffer).setUint32(4 + i * 4, v));
    return out;
  };
  const concat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
  const mvhd = box("mvhd", full([0, 0, 1000, 0xffffffff]));
  const tkhd = box("tkhd", full([0, 0, 1, 0, 0xffffffff]));
  const mdhd = box("mdhd", full([0, 0, 90000, 0]));
  const file = concat(box("ftyp", new Uint8Array(8)), box("moov", concat(mvhd, box("trak", concat(tkhd, box("mdia", mdhd))))));
  assert.equal(MP4.setDuration(file, 6), true);
  const view = new DataView(file.buffer);
  const find = (type) => { for (let i = 0; i < file.length - 4; i++) if (String.fromCharCode(...file.subarray(i, i + 4)) === type) return i - 4; };
  assert.equal(view.getUint32(find("mvhd") + 8 + 4 + 12), 6000);
  assert.equal(view.getUint32(find("tkhd") + 8 + 4 + 16), 6000);
  assert.equal(view.getUint32(find("mdhd") + 8 + 4 + 12), 540000);
});

check("mergeInit handles version-1 (64-bit) mvhd/tkhd/mdhd headers", () => {
  // Envivio-style init: 120-byte mvhd v1; next_track_ID is its last 4 bytes.
  const box = (type, ...parts) => {
    const size = 8 + parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(size);
    new DataView(out.buffer).setUint32(0, size);
    out.set([...type].map((c) => c.charCodeAt(0)), 4);
    let o = 8;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  const fields = (version, layout) => { // layout: [[bytes, value], ...] after version/flags
    const size = 4 + layout.reduce((n, [b]) => n + b, 0);
    const out = new Uint8Array(size);
    const view = new DataView(out.buffer);
    view.setUint8(0, version);
    let o = 4;
    for (const [bytes, value] of layout) {
      if (bytes === 8) view.setBigUint64(o, BigInt(value));
      else if (bytes === 4) view.setUint32(o, value);
      o += bytes;
    }
    return out;
  };
  const init = (id, scale) => {
    const mvhd = box("mvhd", fields(1, [[8, 0], [8, 0], [4, 90000], [8, 0], [4, 0x10000], [2, 0], [10, 0], [36, 0], [24, 0], [4, id + 1]]));
    const tkhd = box("tkhd", fields(1, [[8, 0], [8, 0], [4, id], [4, 0], [8, 0], [8, 0], [2, 0], [2, 0], [2, 0], [2, 0], [36, 0], [4, 0], [4, 0]]));
    const mdhd = box("mdhd", fields(1, [[8, 0], [8, 0], [4, scale], [8, 0], [2, 0], [2, 0]]));
    const trex = box("trex", fields(0, [[4, id], [4, 1], [4, 0], [4, 0], [4, 0]]));
    return box("moov", mvhd, box("trak", tkhd, box("mdia", mdhd)), box("mvex", trex));
  };
  assert.equal(init(257, 90000).subarray(8, 8 + 120).length, 120);
  const {init: merged, audioMap} = MP4.mergeInit(init(257, 90000), init(257, 48000));
  assert.deepEqual([...audioMap.entries()], [[257, 258]]);
  const parsed = MP4.parseInit(merged);
  assert.deepEqual(Array.from(parsed.ids), [257, 258]);
  const view = new DataView(parsed.mvhd.buffer, parsed.mvhd.byteOffset);
  assert.equal(parsed.mvhd.length, 120);
  assert.equal(view.getUint32(116), 259);
  assert.deepEqual([...MP4.trackTimescales(merged).entries()], [[257, 90000], [258, 48000]]);
});

check("HLS versions are listed and a chosen one is honoured", () => {
  const text = ["#EXTM3U", '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",DEFAULT=YES,URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720,AUDIO="a"', "720.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,AUDIO="a"', "1080.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="a"', "720hi.m3u8"].join("\n");
  const meta = HLS.hlsMetadata(text, "https://cdn.test/m/master.m3u8");
  assert.deepEqual(Array.from(meta.variants, (v) => `${v.height}/${v.bandwidth}/${v.audio}`), ["1080/4000000/true", "720/2000000/true", "720/900000/true"]);
  const rows = HLS.lines(text);
  assert.equal(HLS.selectVariant("https://cdn.test/m/master.m3u8", rows).url, "https://cdn.test/m/1080.m3u8");
  assert.equal(HLS.selectVariant("https://cdn.test/m/master.m3u8", rows, {height: 720, bandwidth: 900000}).url, "https://cdn.test/m/720.m3u8");
  // A height that no longer exists falls back to the best one below it.
  assert.equal(HLS.selectVariant("https://cdn.test/m/master.m3u8", rows, {height: 900, bandwidth: 0}).url, "https://cdn.test/m/720hi.m3u8");
  // A version without RESOLUTION (an audio-only stream) is chosen by bitrate, not mistaken for "no choice".
  const withAudio = HLS.lines(text + '\n#EXT-X-STREAM-INF:BANDWIDTH=96000,CODECS="mp4a.40.2"\naudio_only.m3u8');
  assert.equal(HLS.selectVariant("https://cdn.test/m/master.m3u8", withAudio, {height: 0, bandwidth: 96000}).url, "https://cdn.test/m/audio_only.m3u8");
  assert.equal(HLS.hlsMetadata(withAudio.join("\n"), "https://cdn.test/m/master.m3u8").variants.at(-1).codecs, "mp4a.40.2");
});

check("B站, X and 抖音 data give one menu entry per version", () => {
  const cdn = "https://cdn.test/";
  const [bili] = Extract.mediaFromJson(JSON.stringify({data: {dash: {duration: 5, video: [
    {id: 80, codecs: "hev1", height: 1080, baseUrl: cdn + "80h.m4s"}, {id: 80, codecs: "avc1", height: 1080, baseUrl: cdn + "80a.m4s"},
    {id: 64, codecs: "avc1", height: 720, baseUrl: cdn + "64.m4s"}, {id: 116, codecs: "avc1", height: 1080, baseUrl: cdn + "116.m4s"}],
    audio: [{id: 30280, bandwidth: 2, baseUrl: cdn + "a.m4s"}]}}}), "https://www.bilibili.com/video/BV1xx411c7mD/");
  assert.deepEqual(Array.from(bili.variants, (v) => `${v.key}|${v.label}|${v.url.split("/").pop()}`),
    ["116|1080P 60帧|116.m4s", "80|1080P|80a.m4s", "64|720P|64.m4s"]);
  assert.equal(bili.audioOnly, true);

  const [x] = Extract.mediaFromJson(JSON.stringify({rest_id: "1", legacy: {full_text: "t", extended_entities: {media: [{id_str: "9",
    video_info: {variants: [{content_type: "video/mp4", bitrate: 832000, url: cdn + "vid/640x360/a.mp4"},
      {content_type: "video/mp4", bitrate: 2176000, url: cdn + "vid/1280x720/b.mp4"}]}}]}}}), "https://x.com/i/api/graphql/x");
  assert.deepEqual(Array.from(x.variants, (v) => v.label), ["720p", "360p"]);

  const [douyin] = Extract.mediaFromJson(JSON.stringify({aweme_id: "7", desc: "d", video: {duration: 5000, bit_rate: [
    {bit_rate: 3000000, is_h265: 1, play_addr: {width: 1080, height: 1920, url_list: [cdn + "1080h265.mp4"]}},
    {bit_rate: 2000000, is_h265: 0, play_addr: {width: 1080, height: 1920, url_list: [cdn + "1080.mp4"]}},
    {bit_rate: 900000, is_h265: 0, play_addr: {width: 720, height: 1280, url_list: [cdn + "720.mp4"]}}]}}), "https://www.douyin.com/aweme/v1/web/aweme/detail/");
  assert.deepEqual(Array.from(douyin.variants, (v) => `${v.label}|${v.url.split("/").pop()}`), ["1080p|1080.mp4", "720p|720.mp4"]);
});

check("icons are valid PNGs of the declared sizes", () => {
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../extension/manifest.json", import.meta.url)), "utf8"));
  for (const [size, path] of Object.entries(manifest.icons)) {
    const png = readFileSync(fileURLToPath(new URL("../extension/" + path, import.meta.url)));
    assert.equal(png.subarray(1, 4).toString("latin1"), "PNG", path);
    assert.equal(png.readUInt32BE(16), Number(size), path);
    assert.equal(png.readUInt32BE(20), Number(size), path);
  }
  assert.deepEqual(manifest.action.default_icon, manifest.icons);
});

let failed = 0;
for (const [name, fn] of checks) {
  try { fn(); console.log("ok   " + name); }
  catch (error) { failed++; console.log("FAIL " + name + "\n     " + (error.stack || error).toString().split("\n").slice(0, 4).join("\n     ")); }
}
console.log(`${checks.length - failed}/${checks.length} passed`);
process.exit(failed ? 1 : 0);
