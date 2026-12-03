"""End-to-end tests: load the extension into Chrome and save locally generated media.

Needs Google Chrome, FFmpeg/FFprobe and Python Playwright (pip install playwright).
openssl is optional (the YouTube hand-off test is skipped without it). Run:
    python -X utf8 -m unittest discover -s tests -v
"""
import functools
import http.server
import json
from pathlib import Path
import re
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.parse

ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / "extension"
from playwright.sync_api import sync_playwright, expect  # noqa: E402

PAGE = """<!doctype html><meta charset="utf-8"><title>扩展测试 · 本地作品</title>
<h1>本地播放页</h1>
<video id="player" src="/media/clip.mp4" muted autoplay playsinline width="480" height="270"></video>
<script>
  // Behave like a web player: request playlists with fetch and XHR.
  async function load(url) { const r = await fetch(url); return r.text(); }
  load('/media/ts/master.m3u8').then(() => load('/media/ts/media.m3u8'));
  load('/media/fmp4/media.m3u8');
  // Separate audio renditions (playerrecord-style): fMP4 byte ranges, and TS.
  load('/media/sep_cmaf/master.m3u8');
  load('/media/sep_ts/master.m3u8');
  load('/media/sep_norange/master.m3u8');
  const xhr = new XMLHttpRequest();
  xhr.open('GET', '/media/aes/media.m3u8');
  xhr.send();
  // Literal player configuration that is never requested by the page.
  var playerSetup = { file: "/media/config/master.m3u8" };
</script>"""


# Two posts in a feed, the second an ad. Like X, the <video> elements play from
# blob: URLs; only the poster names the media, and the API JSON lists its MP4s.
X_PAGE = """<!doctype html><meta charset="utf-8"><title>动态 · 本地测试</title>
<style>video { display: block; background: #222; margin: 12px 0; }</style>
<article id="post"><a href="/someone/status/900"><time>1 小时</time></a><p>第一条帖子</p>
  <div><video width="400" height="225" poster="/pbs/ext_tw_video_thumb/111/pu/img/a.jpg"></video></div></article>
<article id="ad"><a href="/brand/status/901"><time>推广</time></a><p>推广内容</p>
  <div><video width="400" height="225" poster="/pbs/amplify_video_thumb/222/img/b.jpg"></video></div></article>
<script>fetch('/i/api/graphql/abc/HomeTimeline').then((r) => r.json());</script>"""

# A segmented (MSE) player: the element shows a blob: URL, the playlist comes from the network.
MSE_PAGE = """<!doctype html><meta charset="utf-8"><title>分片播放 · 本地测试</title>
<video id="player" width="480" height="270" style="background:#222"></video>
<script>
  document.querySelector('#player').src = URL.createObjectURL(new MediaSource());
  fetch('/media/ts/master.m3u8').then((r) => r.text()).then(() => fetch('/media/ts/media.m3u8'));
</script>"""


# Stand-in for www.youtube.com (served over HTTPS through --host-resolver-rules):
# the main player of a watch page, and a feed-style hover preview of another video.
YOUTUBE_PAGE = """<!doctype html><meta charset="utf-8"><title>本地 YouTube 测试</title>
<div id="movie_player"><video width="640" height="360" style="background:#222"></video></div>
<div class="related"><a href="/watch?v=zyxwvutsrqp">相关视频</a>
  <div><div><video width="320" height="180" style="background:#444"></video></div></div></div>"""


class YouTubeHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        body = YOUTUBE_PAGE.encode("utf-8") if self.path.startswith("/watch?v=") else b"not found"
        self.send_response(200 if self.path.startswith("/watch?v=") else 404)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class WorkbenchStub(http.server.BaseHTTPRequestHandler):
    """Stands in for the desktop 拾流 workbench at 127.0.0.1: any page answers."""
    def log_message(self, *args):
        pass

    def do_GET(self):
        body = b"<!doctype html><title>workbench</title>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


MPD_PARSER_CHECKS = r"""() => {
  const D = globalThis.ShiliuDASH;
  const failures = [];
  const check = (name, fn) => { try { fn(); } catch (e) { failures.push(name + ": " + e.message); } };
  const eq = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(JSON.stringify(a) + " != " + JSON.stringify(b)); };
  const throws = (fn, pattern) => { try { fn(); } catch (e) { if (pattern.test(e.message)) return; throw new Error("wrong error: " + e.message); } throw new Error("no error"); };
  const mpd = (body, attrs = 'type="static" mediaPresentationDuration="PT8S"') =>
    `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" ${attrs}><BaseURL>https://cdn.test/v/</BaseURL>${body}</MPD>`;
  const url = "https://site.test/play/manifest.mpd";

  check("inherited template refined per representation", () => {
    const m = D.parseMPD(mpd(`<Period><AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" media="$RepresentationID$/$Number%03d$.m4s" initialization="$RepresentationID$/init.mp4">
        <SegmentTimeline><S t="0" d="2000" r="3"/></SegmentTimeline></SegmentTemplate>
      <Representation id="hd" bandwidth="9" height="720" codecs="avc1.64001f"><SegmentTemplate startNumber="5"/></Representation>
    </AdaptationSet></Period>`), url);
    const rep = m.adaptations[0].representations[0];
    eq(rep.init.url, "https://cdn.test/v/hd/init.mp4");
    eq(rep.segments.map((s) => s.url.split("/").pop()), ["005.m4s", "006.m4s", "007.m4s", "008.m4s"]);
  });
  check("SegmentList byte ranges of the BaseURL file", () => {
    const m = D.parseMPD(mpd(`<Period><AdaptationSet contentType="audio"><Representation id="a" mimeType="audio/mp4" bandwidth="1">
      <BaseURL>a.mp4</BaseURL><SegmentList><Initialization range="0-99"/>
      <SegmentURL mediaRange="100-199"/><SegmentURL mediaRange="200-299"/></SegmentList></Representation></AdaptationSet></Period>`), url);
    const rep = m.adaptations[0].representations[0];
    eq(rep.init, {url: "https://cdn.test/v/a.mp4", range: {start: 0, end: 99}});
    eq(rep.segments, [{url: "https://cdn.test/v/a.mp4", range: {start: 100, end: 199}}, {url: "https://cdn.test/v/a.mp4", range: {start: 200, end: 299}}]);
  });
  check("timeline r=-1 repeats to the end of the Period", () => {
    const m = D.parseMPD(mpd(`<Period><AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="v" bandwidth="1">
      <SegmentTemplate timescale="10" media="$Time$.m4s"><SegmentTimeline><S t="0" d="20" r="-1"/></SegmentTimeline></SegmentTemplate>
      </Representation></AdaptationSet></Period>`), url);
    eq(m.adaptations[0].representations[0].segments.map((s) => s.url.split("/").pop()), ["0.m4s", "20.m4s", "40.m4s", "60.m4s"]);
  });
  check("SegmentBase is one file per track", () => {
    const m = D.parseMPD(mpd(`<Period><AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="v" bandwidth="1">
      <BaseURL>whole.mp4</BaseURL><SegmentBase indexRange="10-20"/></Representation></AdaptationSet></Period>`), url);
    eq(m.adaptations[0].representations[0].file, "https://cdn.test/v/whole.mp4");
  });
  const two = (video) => mpd(`<Period><AdaptationSet contentType="video">${video}</AdaptationSet>
    <AdaptationSet contentType="audio"><Representation id="lo" mimeType="audio/mp4" codecs="mp4a.40.5" bandwidth="1"><BaseURL>lo.mp4</BaseURL></Representation>
    <Representation id="hi" mimeType="audio/mp4" codecs="mp4a.40.2" bandwidth="9"><BaseURL>hi.mp4</BaseURL></Representation></AdaptationSet></Period>`);
  check("H.264 preferred at the same height; best audio", () => {
    const {video, audio} = D.pickTracks(D.parseMPD(two(`
      <Representation id="hevc" mimeType="video/mp4" codecs="hvc1.1.6" height="1080" bandwidth="5"><BaseURL>h.mp4</BaseURL></Representation>
      <Representation id="avc" mimeType="video/mp4" codecs="avc1.640028" height="1080" bandwidth="4"><BaseURL>a.mp4</BaseURL></Representation>
      <Representation id="low" mimeType="video/mp4" codecs="avc1.64001e" height="480" bandwidth="9"><BaseURL>l.mp4</BaseURL></Representation>`), url));
    eq([video.id, audio.id], ["avc", "hi"]);
  });
  check("WebM-only refused", () => throws(() => D.pickTracks(D.parseMPD(two(
    `<Representation id="w" mimeType="video/webm" codecs="vp9" height="1080" bandwidth="1"><BaseURL>w.webm</BaseURL></Representation>`), url)), /WebM/));
  check("DRM refused", () => throws(() => D.pickTracks(D.parseMPD(mpd(`<Period><AdaptationSet contentType="video" mimeType="video/mp4">
    <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
    <Representation id="v" bandwidth="1"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet></Period>`), url)), /DRM/));
  check("live refused", () => throws(() => D.pickTracks(D.parseMPD(mpd(`<Period><AdaptationSet contentType="video" mimeType="video/mp4">
    <Representation id="v" bandwidth="1"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet></Period>`, 'type="dynamic"'), url)), /直播/));
  check("multi-Period refused", () => throws(() => D.pickTracks(D.parseMPD(mpd(
    `<Period duration="PT4S"><AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="v" bandwidth="1"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet></Period>
     <Period duration="PT4S"><AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="v" bandwidth="1"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet></Period>`), url)), /Period/));
  check("quality options and choices", () => {
    const m = D.parseMPD(two(`
      <Representation id="a1080" mimeType="video/mp4" codecs="avc1" height="1080" bandwidth="4"><BaseURL>a.mp4</BaseURL></Representation>
      <Representation id="h1080" mimeType="video/mp4" codecs="hvc1" height="1080" bandwidth="5"><BaseURL>h.mp4</BaseURL></Representation>
      <Representation id="a720" mimeType="video/mp4" codecs="avc1" height="720" bandwidth="2"><BaseURL>b.mp4</BaseURL></Representation>`), url);
    const options = D.qualityOptions(m);
    eq(options.variants.map((v) => v.label), ["1080p", "720p"]);
    eq(options.audio, true);
    eq(D.pickTracks(m, {height: 720}).video.id, "a720");
    eq(D.pickTracks(m, {height: 480}).video.id, "a1080");
    const only = D.pickTracks(m, {audioOnly: true});
    eq([only.video, only.audio.id], [null, "hi"]);
  });
  check("durations", () => { eq(D.parseDuration("PT1H2M3.5S"), 3723.5); eq(D.parseDuration("P1DT1S"), 86401); eq(D.parseDuration("bad"), null); });
  return failures.length ? failures.join("\n") : "ok";
}"""


def free_port():
    with socket.socket() as probe_socket:
        probe_socket.bind(("127.0.0.1", 0))
        return probe_socket.getsockname()[1]


def bilibili_playinfo(origin):
    """B站-shaped playurl data: H.264 and HEVC at the top quality (the HEVC file
    does not exist, so choosing it fails), a lower quality, one audio track."""
    media = origin + "media/bili/"
    return {"code": 0, "data": {"timelength": 8000, "dash": {"duration": 8, "video": [
        {"id": 80, "codecs": "hev1.1.6.L90.90", "bandwidth": 300000, "height": 180, "baseUrl": media + "missing_hevc.m4s"},
        # Main server starts refusing after the first chunk; the backup serves the rest.
        {"id": 80, "codecs": "avc1.64000c", "bandwidth": 200000, "height": 180,
         "baseUrl": origin + "media/bili_flaky/v80.m4s", "backupUrl": [media + "v80.m4s"]},
        {"id": 32, "codecs": "avc1.64000c", "bandwidth": 50000, "height": 90, "base_url": media + "v32.m4s"}],
        # The best audio's main server refuses (like a dead mirror); its backup works.
        "audio": [{"id": 30216, "bandwidth": 30000, "baseUrl": media + "missing_low_audio.m4s"},
                  {"id": 30280, "bandwidth": 64000, "baseUrl": origin + "media/bili_dead/a.m4s",
                   "backupUrl": [media + "a.m4s"]}]}}}


def bilibili_page(origin, title, inline):
    data = "<script>window.__playinfo__=" + json.dumps(bilibili_playinfo(origin)) + "</script>" if inline else (
        "<script>fetch('/x/player/wbi/playurl?avid=1&bvid=BV1Test0000a&cid=2', {credentials: 'include'})"
        ".then((r) => r.json());</script>")
    return f"""<!doctype html><meta charset="utf-8"><title>{title}_哔哩哔哩_bilibili</title>
<video id="player" width="480" height="270" style="background:#222"></video>
<script>document.querySelector('#player').src = URL.createObjectURL(new MediaSource());</script>{data}"""


# A page whose player loads four MPD layouts (as fetch() requests).
DASH_PAGE = """<!doctype html><meta charset="utf-8"><title>DASH 测试</title>
<video width="480" height="270" style="background:#222"></video>
<script>
  for (const name of ['dash_tl', 'dash_num', 'dash_list', 'dash_base', 'dash_vonly'])
    fetch('/media/' + name + '/manifest.mpd').then((r) => r.text());
  // A player reading one track by byte range: not a whole video, must not be listed.
  fetch('/media/dash_list/manifest-stream0.mp4', {headers: {Range: 'bytes=0-999'}}).then((r) => r.arrayBuffer());
</script>"""

# On-demand profile: one fragmented MP4 per track, described by SegmentBase.
SEGMENT_BASE_MPD = """<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT6S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">
 <Period>
  <AdaptationSet contentType="video" mimeType="video/mp4">
   <Representation id="v" codecs="avc1.64000c" bandwidth="250000" width="320" height="180">
    <BaseURL>video.mp4</BaseURL><SegmentBase indexRange="816-867"><Initialization range="0-815"/></SegmentBase>
   </Representation>
  </AdaptationSet>
  <AdaptationSet contentType="audio" mimeType="audio/mp4">
   <Representation id="a" codecs="mp4a.40.2" bandwidth="64000"><BaseURL>audio.mp4</BaseURL><SegmentBase/></Representation>
  </AdaptationSet>
 </Period>
</MPD>"""


# A segmented player whose master playlist offers two versions.
QUALITY_PAGE = """<!doctype html><meta charset="utf-8"><title>画质选择测试</title>
<video id="player" width="480" height="270" style="background:#222"></video>
<script>
  document.querySelector('#player').src = URL.createObjectURL(new MediaSource());
  fetch('/media/multi/master.m3u8').then((r) => r.text());
</script>"""


# Like a real embedded player (playerrecord-style): an MSE <video> whose stream has a separate audio
# playlist, loaded before the video one; ad streams in the page then keep
# adding new segment files until the capture list overflows. Also an H.265
# stream (mux.js can only read its audio) and an audio playlist on its own.
SILENT_PAGE = """<!doctype html><meta charset="utf-8"><title>只有声音测试</title>
<video id="player" width="480" height="270" style="background:#222"></video>
<script>
  const source = new MediaSource();
  document.querySelector('#player').src = URL.createObjectURL(source);
  source.addEventListener('sourceopen', () => { source.duration = 6; });
  const get = (url) => fetch(url).then((r) => r.text());
  get('/media/sep_ts/master.m3u8')
    .then(() => get('/media/sep_ts/stream_1.m3u8'))
    .then(() => get('/media/sep_ts/stream_0.m3u8'))
    .then(() => Promise.all([get('/media/hevc/media.m3u8'), get('/media/sep_cmaf/stream_1.m3u8')]))
    .then(async () => {
      for (let i = 0; i < 170; i++) await fetch('/media/ads/ad.mp4?n=' + i);
      document.body.dataset.flooded = '1';
    });
</script>"""


def timeline_json(origin):
    def post(post_id, media_id, text, name):
        return {"rest_id": post_id, "legacy": {"full_text": text, "extended_entities": {"media": [{
            "id_str": media_id, "video_info": {"duration_millis": 0, "variants": [
                {"content_type": "application/x-mpegURL", "url": origin + "media/" + name + ".m3u8"},
                {"content_type": "video/mp4", "bitrate": 256000, "url": origin + "media/" + name + "_low.mp4"},
                {"content_type": "video/mp4", "bitrate": 832000, "url": origin + "media/" + name + ".mp4"}]}}]}}}
    return {"data": {"timeline": {"entries": [
        {"content": {"tweet_results": {"result": post("900", "111", "第一条帖子", "x111")}}},
        {"content": {"tweet_results": {"result": post("901", "222", "推广内容", "x222")}}}]}}}


class FixtureHandler(http.server.SimpleHTTPRequestHandler):
    """Media under /media/ requires the page's Referer, like many video CDNs."""
    page_origin = ""

    def log_message(self, *args):
        pass

    def do_GET(self):
        pages = {"/page.html": PAGE, "/x.html": X_PAGE, "/mse.html": MSE_PAGE, "/dash.html": DASH_PAGE, "/quality.html": QUALITY_PAGE, "/silent.html": SILENT_PAGE,
                 "/bili_inline.html": bilibili_page(self.page_origin, "页面内数据", True),
                 "/bili_api.html": bilibili_page(self.page_origin, "接口数据", False)}
        apis = {"/i/api/graphql/": timeline_json, "/x/player/wbi/playurl": bilibili_playinfo}
        api = next((build for prefix, build in apis.items() if self.path.startswith(prefix)), None)
        if self.path in pages or api:
            if self.path in pages:
                body, kind = pages[self.path].encode("utf-8"), "text/html; charset=utf-8"
            else:
                body, kind = json.dumps(api(self.page_origin)).encode("utf-8"), "application/json"
            self.send_response(200)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path.startswith("/media/") and not self.headers.get("Referer", "").startswith(self.page_origin):
            self.send_error(403, "Referer required")
            return
        requested = self.headers.get("Range", "")
        if self.path.startswith("/media/bili_dead/"):
            self.send_error(403, "Mirror refuses")
            return
        if self.path.startswith("/media/bili_flaky/"):
            if not requested.startswith("bytes=0-"):
                self.send_error(403, "Mirror stopped serving")
                return
            self.path = self.path.replace("/media/bili_flaky/", "/media/bili/", 1)
        # Like B站's video servers: only closed byte ranges are served.
        if self.path.startswith("/media/bili/") and not re.fullmatch(r"bytes=\d+-\d+", requested):
            self.send_error(403, "Range required")
            return
        if self.path.startswith(("/media/sep_cmaf/", "/media/bili/", "/media/dash_")) and requested.startswith("bytes="):
            path = Path(self.translate_path(self.path))
            data = path.read_bytes()
            start, end = (int(value) for value in requested[6:].split("-"))
            if start >= len(data):
                self.send_error(416)
                return
            chunk = data[start:end + 1]
            self.send_response(206)
            self.send_header("Content-Type", self.guess_type(str(path)))
            self.send_header("Content-Range", f"bytes {start}-{start + len(chunk) - 1}/{len(data)}")
            self.send_header("Content-Length", str(len(chunk)))
            self.end_headers()
            self.wfile.write(chunk)
            return
        super().do_GET()

    def guess_type(self, path):
        if str(path).endswith(".m3u8"):
            return "application/vnd.apple.mpegurl"
        if str(path).endswith(".mpd"):
            return "application/dash+xml"
        return super().guess_type(path)


def ffmpeg(*args, cwd=None):
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True, timeout=120, cwd=cwd)


def source_args(seconds):
    return ["-f", "lavfi", "-i", f"testsrc2=s=320x180:r=25:d={seconds}",
            "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "25", "-sc_threshold", "0",
            "-c:a", "aac", "-b:a", "64k", "-shortest"]


def video_width(path):
    info = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width", "-of", "json", str(path)], timeout=30))
    return info["streams"][0]["width"]


def probe(path):
    info = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type",
        "-of", "json", str(path)], timeout=30))
    return float(info["format"]["duration"]), {s["codec_type"] for s in info["streams"]}


def open_with_extension(playwright, profile, downloads, args=()):
    """Chrome 137+ ignores --load-extension; load the unpacked folder over CDP instead."""
    context = playwright.chromium.launch_persistent_context(
        str(profile), channel="chrome", headless=True, downloads_path=str(downloads),
        args=["--enable-unsafe-extension-debugging", *args], ignore_default_args=["--disable-extensions"])
    session = context.browser.new_browser_cdp_session()
    extension_id = session.send("Extensions.loadUnpacked", {"path": str(EXTENSION)})["id"]
    worker = next((w for w in context.service_workers if extension_id in w.url), None)
    if worker is None:
        worker = context.wait_for_event("serviceworker", predicate=lambda w: extension_id in w.url)
    return context, worker, extension_id


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "需要 FFmpeg")
class ExtensionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix="shiliu_extension_")
        cls.work = Path(cls.temp.name).resolve()
        media = cls.work / "site" / "media"
        for name in ("ts", "aes", "fmp4", "config"):
            (media / name).mkdir(parents=True)
        ffmpeg(*source_args(10), "-movflags", "+faststart", str(media / "clip.mp4"))
        # Plain TS HLS behind a master playlist; each segment gets a fake image
        # prefix, as on sites that disguise segments (download_hls.clean_segment).
        ffmpeg(*source_args(6), "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
               "-hls_segment_filename", str(media / "ts" / "seg_%03d.ts"), str(media / "ts" / "media.m3u8"))
        for segment in (media / "ts").glob("seg_*.ts"):
            segment.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\0" * 62 + segment.read_bytes())
        (media / "ts" / "master.m3u8").write_text(
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=320x180\nmedia.m3u8\n", encoding="utf-8")
        # AES-128 encrypted HLS.
        (media / "aes" / "enc.key").write_bytes(bytes(range(16)))
        info = cls.work / "keyinfo.txt"
        info.write_text(f"enc.key\n{media / 'aes' / 'enc.key'}\n", encoding="utf-8")
        ffmpeg(*source_args(6), "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
               "-hls_key_info_file", str(info),
               "-hls_segment_filename", str(media / "aes" / "seg_%03d.ts"), str(media / "aes" / "media.m3u8"))
        # fMP4 HLS (EXT-X-MAP).
        ffmpeg(*source_args(6), "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
               "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4",
               "-hls_segment_filename", "seg_%03d.m4s", "media.m3u8", cwd=media / "fmp4")
        shutil.copytree(media / "ts", media / "config", dirs_exist_ok=True)
        # Video and audio as separate playlists in one audio group.
        separate = ["-map", "0:v", "-map", "1:a", "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
                    "-var_stream_map", "v:0,agroup:aud a:0,agroup:aud,default:yes", "-master_pl_name", "master.m3u8"]
        for name in ("sep_cmaf", "sep_ts"):
            (media / name).mkdir()
        ffmpeg(*source_args(6), *separate, "-hls_segment_type", "fmp4", "-hls_flags", "single_file",
               "stream_%v.m3u8", cwd=media / "sep_cmaf")
        ffmpeg(*source_args(6), *separate, "-hls_segment_filename", "s%v_%03d.ts", "stream_%v.m3u8",
               cwd=media / "sep_ts")
        # The same byte-range stream from a server that ignores Range requests.
        shutil.copytree(media / "sep_cmaf", media / "sep_norange")
        # B站-style DASH: one fragmented MP4 (.m4s) per track, with sidx indexes.
        bili = media / "bili"
        bili.mkdir()
        dash = ["-f", "dash", "-single_file", "1", "-seg_duration", "2", "-use_template", "0", "-use_timeline", "0"]
        ffmpeg(*source_args(8), "-map", "0:v", "-map", "1:a", *dash,
               "-adaptation_sets", "id=0,streams=v id=1,streams=a", "hi.mpd", cwd=bili)
        (bili / "hi-stream0.mp4").rename(bili / "v80.m4s")
        (bili / "hi-stream1.mp4").rename(bili / "a.m4s")
        ffmpeg("-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=8", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "25",
               *dash, "lo.mpd", cwd=bili)
        (bili / "lo-stream0.mp4").rename(bili / "v32.m4s")
        # Generic DASH: SegmentTemplate with a timeline, with $Number$ and a
        # duration, SegmentList byte ranges of one file, and SegmentBase.
        dash_args = ["-map", "0:v", "-map", "1:a", "-f", "dash", "-seg_duration", "2",
                     "-adaptation_sets", "id=0,streams=v id=1,streams=a"]
        for name, extra in (("dash_tl", ["-use_template", "1", "-use_timeline", "1"]),
                            ("dash_num", ["-use_template", "1", "-use_timeline", "0"]),
                            ("dash_list", ["-single_file", "1", "-use_template", "0", "-use_timeline", "0"])):
            (media / name).mkdir()
            ffmpeg(*source_args(6), *dash_args, *extra, "manifest.mpd", cwd=media / name)
        (media / "dash_vonly").mkdir()
        ffmpeg("-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "25",
               "-f", "dash", "-seg_duration", "2", "manifest.mpd", cwd=media / "dash_vonly")
        # Two versions of one stream for the quality menu: 320x180 and 160x90.
        (media / "multi").mkdir()
        for name, size in (("hi", "320x180"), ("lo", "160x90")):
            ffmpeg("-f", "lavfi", "-i", f"testsrc2=s={size}:r=25:d=6", "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
                   "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "25", "-c:a", "aac", "-shortest",
                   "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
                   "-hls_segment_filename", f"{name}_%03d.ts", f"{name}.m3u8", cwd=media / "multi")
        (media / "multi" / "master.m3u8").write_text(
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180\nhi.m3u8\n"
            "#EXT-X-STREAM-INF:BANDWIDTH=120000,RESOLUTION=160x90\nlo.m3u8\n", encoding="utf-8")
        (media / "dash_base").mkdir()
        shutil.copyfile(media / "dash_list" / "manifest-stream0.mp4", media / "dash_base" / "video.mp4")
        shutil.copyfile(media / "dash_list" / "manifest-stream1.mp4", media / "dash_base" / "audio.mp4")
        (media / "dash_base" / "manifest.mpd").write_text(SEGMENT_BASE_MPD, encoding="utf-8")
        ffmpeg(*source_args(5), "-movflags", "+faststart", str(media / "x111.mp4"))
        ffmpeg(*source_args(8), "-movflags", "+faststart", str(media / "x222.mp4"))
        # Small ad clips, and an H.265 + AAC stream in TS segments.
        (media / "ads").mkdir()
        ffmpeg("-f", "lavfi", "-i", "testsrc2=s=64x36:r=10:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(media / "ads" / "ad.mp4"))
        (media / "hevc").mkdir()
        try:
            ffmpeg("-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=6", "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
                   "-c:v", "libx265", "-x265-params", "log-level=error", "-c:a", "aac", "-shortest",
                   "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod",
                   "-hls_segment_filename", "h_%03d.ts", "media.m3u8", cwd=media / "hevc")
            cls.hevc = True
        except subprocess.CalledProcessError:
            cls.hevc = False  # this FFmpeg has no H.265 encoder

        handler = functools.partial(FixtureHandler, directory=str(cls.work / "site"))
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        FixtureHandler.page_origin = f"http://127.0.0.1:{cls.server.server_port}/"
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.page_url = FixtureHandler.page_origin + "page.html"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.temp.cleanup()

    def test_detect_rank_and_save_hls_variants_and_file(self):
        with sync_playwright() as playwright:
            context, worker, extension_id = open_with_extension(
                playwright, self.work / "profile", self.work / "downloads")
            try:
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.goto(self.page_url, wait_until="networkidle")
                page.wait_for_function("document.querySelector('#player').readyState >= 1")
                tab_id = worker.evaluate("async (url) => (await chrome.tabs.query({url}))[0].id", self.page_url)

                popup = context.new_page()
                popup.goto(f"chrome-extension://{extension_id}/popup.html?tabId={tab_id}")
                origin = FixtureHandler.page_origin
                wanted = {
                    "ts": origin + "media/ts/master.m3u8",
                    "aes": origin + "media/aes/media.m3u8",
                    "fmp4": origin + "media/fmp4/media.m3u8",
                    "file": origin + "media/clip.mp4",
                    "sep_cmaf": origin + "media/sep_cmaf/master.m3u8",
                    "sep_ts": origin + "media/sep_ts/master.m3u8",
                    "sep_norange": origin + "media/sep_norange/master.m3u8",
                }
                for url in [*wanted.values(), origin + "media/config/master.m3u8"]:
                    expect(popup.locator(f'[data-save="{url}"]')).to_have_count(1, timeout=15000)
                # The variant playlist is folded into its master, as in rank_candidates().
                expect(popup.locator(f'[data-save="{origin}media/ts/media.m3u8"]')).to_have_count(0)
                expect(popup.locator(".candidate").first).to_contain_text("clip.mp4")
                expect(popup.get_by_text("来自网页播放器配置")).to_have_count(1)

                with context.expect_page() as opened:
                    popup.locator(f'[data-save="{wanted["ts"]}"]').click()
                downloader = opened.value
                for key in ("aes", "fmp4", "file", "sep_cmaf", "sep_ts", "sep_norange"):
                    popup.locator(f'[data-save="{wanted[key]}"]').click()
                expect(downloader.locator(".job")).to_have_count(7)
                try:
                    expect(downloader.locator('.job[data-status="done"]')).to_have_count(7, timeout=120000)
                except AssertionError:
                    self.fail("\n\n".join(downloader.locator(".job").all_inner_texts()))

                outputs = downloader.locator(".job").evaluate_all("items => items.map(i => i.dataset.output)")
                self.assertEqual(len(outputs), 7)
                durations = []
                for output in outputs:
                    path = Path(output)
                    self.assertTrue(path.is_file(), output)
                    duration, streams = probe(path)
                    self.assertEqual(streams, {"video", "audio"}, output)
                    durations.append(round(duration))
                self.assertEqual(sorted(durations), [6, 6, 6, 6, 6, 6, 10])

                worker.evaluate("""() => { self.__created = [];
                    chrome.tabs.onCreated.addListener((tab) => self.__created.push(tab.pendingUrl || tab.url)); }""")
                popup.locator("#send-pc").click()
                created = worker.evaluate("""async () => {
                    for (let i = 0; i < 50 && !self.__created.length; i++) await new Promise((r) => setTimeout(r, 100));
                    return self.__created; }""")
                self.assertEqual(created, ["http://127.0.0.1:8765/#url=" + urllib.parse.quote(self.page_url, safe="")])
                self.assertEqual(errors, [])
            finally:
                context.close()

    def wait_for_capture(self, worker, page_url, needle):
        found = worker.evaluate("""async ([url, needle]) => {
            for (let i = 0; i < 100; i++) {
                const [tab] = await chrome.tabs.query({url});
                const key = `tab:${tab.id}`;
                const state = (await chrome.storage.session.get(key))[key];
                if (state && JSON.stringify(state.candidates).includes(needle)) return true;
                await new Promise((r) => setTimeout(r, 100));
            }
            return false; }""", [page_url, needle])
        self.assertTrue(found, f"扩展没有捕获到 {needle}")

    def hover_and_click(self, page, video):
        box = video.bounding_box()
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        button = page.locator("shiliu-overlay").locator(".dl")
        expect(button).to_be_visible()
        expect(button).to_have_text("下载")
        button.click()
        expect(button).to_have_text("已加入下载")

    def test_hover_button_downloads_the_video_under_the_pointer(self):
        origin = FixtureHandler.page_origin
        with sync_playwright() as playwright:
            context, worker, _ = open_with_extension(playwright, self.work / "profile2", self.work / "downloads2")
            try:
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                # Feed with an ad: each button downloads its own post's MP4 (highest bitrate).
                page.goto(origin + "x.html", wait_until="networkidle")
                self.wait_for_capture(worker, origin + "x.html", "x222.mp4")
                with context.expect_page() as opened:
                    self.hover_and_click(page, page.locator("#ad video"))
                downloader = opened.value
                self.hover_and_click(page, page.locator("#post video"))
                # Ordinary <video src>, then a blob: (MSE) player backed by an HLS playlist.
                page.goto(self.page_url, wait_until="networkidle")
                page.wait_for_function("document.querySelector('#player').readyState >= 1")
                self.hover_and_click(page, page.locator("#player"))
                page.goto(origin + "mse.html", wait_until="networkidle")
                self.wait_for_capture(worker, origin + "mse.html", "media/ts/master.m3u8")
                self.hover_and_click(page, page.locator("#player"))

                try:
                    expect(downloader.locator('.job[data-status="done"]')).to_have_count(4, timeout=90000)
                except AssertionError:
                    self.fail("\n\n".join(downloader.locator(".job").all_inner_texts()))
                jobs = downloader.locator(".job").evaluate_all(
                    "items => items.map(i => [i.querySelector('.job-title').textContent, i.dataset.output])")
                results = {}
                for title, output in jobs:
                    duration, streams = probe(output)
                    self.assertEqual(streams, {"video", "audio"}, title)
                    results.setdefault(title, []).append(round(duration))
                self.assertEqual(results.pop("推广内容"), [8])
                self.assertEqual(results.pop("第一条帖子"), [5])
                self.assertEqual(results.pop("扩展测试 · 本地作品"), [10])
                self.assertEqual(results.pop("分片播放 · 本地测试"), [6])
                self.assertEqual(results, {})
                self.assertEqual(errors, [])
            finally:
                context.close()

    def test_mpd_layouts_download_as_one_file_with_audio(self):
        origin = FixtureHandler.page_origin
        with sync_playwright() as playwright:
            context, worker, extension_id = open_with_extension(playwright, self.work / "profile_dash", self.work / "downloads_dash")
            try:
                # Small range chunks: the single-file layouts are read in several pieces.
                worker.evaluate("() => chrome.storage.local.set({rangeChunk: 65536})")
                page = context.new_page()
                page.goto(origin + "dash.html", wait_until="networkidle")
                names = ("dash_tl", "dash_num", "dash_list", "dash_base", "dash_vonly")
                for name in names:
                    self.wait_for_capture(worker, origin + "dash.html", f"media/{name}/manifest.mpd")
                tab_id = worker.evaluate("async (url) => (await chrome.tabs.query({url}))[0].id", origin + "dash.html")
                popup = context.new_page()
                popup.goto(f"chrome-extension://{extension_id}/popup.html?tabId={tab_id}")
                downloader = None
                for name in names:
                    button = popup.locator(f'[data-save="{origin}media/{name}/manifest.mpd"]')
                    if downloader is None:
                        with context.expect_page() as opened:
                            button.click()
                        downloader = opened.value
                    else:
                        button.click()
                try:
                    # Wait for every job to finish (saved or not) before reading results.
                    expect(downloader.locator('.job[data-status="queued"], .job[data-status="running"]')).to_have_count(0, timeout=90000)
                    expect(downloader.locator('.job[data-status="done"]')).to_have_count(5)
                except AssertionError:
                    self.fail("\n\n".join(downloader.locator(".job").all_inner_texts()))
                kinds = []
                for output in downloader.locator(".job").evaluate_all("items => items.map(i => i.dataset.output)"):
                    duration, streams = probe(output)
                    kinds.append("+".join(sorted(streams)))
                    self.assertLess(abs(duration - 6), 0.2, output)
                    decoded = subprocess.run(["ffmpeg", "-v", "error", "-xerror", "-i", output, "-f", "null", "-"],
                                             capture_output=True, timeout=60)
                    self.assertEqual(decoded.returncode, 0, decoded.stderr.decode("utf-8", "replace"))
                # Four layouts merged with their audio; the video-only MPD stays video-only.
                self.assertEqual(sorted(kinds), ["audio+video"] * 4 + ["video"])
            finally:
                context.close()

    def wait_jobs(self, worker, count, timeout=90):
        """All jobs from storage once `count` exist and none is still pending."""
        jobs = []
        deadline = time.time() + timeout
        while time.time() < deadline:
            jobs = worker.evaluate("""async () => Object.entries(await chrome.storage.session.get(null))
                .filter(([k]) => k.startsWith('job:')).map(([, j]) => j).sort((a, b) => a.created - b.created)""")
            if len(jobs) >= count and all(j["status"] not in ("queued", "running") for j in jobs):
                return jobs
            time.sleep(1)
        self.fail(f"jobs did not finish: {jobs}")

    def open_menu(self, page, video):
        box = video.bounding_box()
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        more = page.locator("shiliu-overlay").locator(".more")
        expect(more).to_be_visible()
        more.click()
        menu = page.locator("shiliu-overlay").locator(".menu button")
        expect(menu.first).to_be_visible()
        return menu

    def test_quality_menu_audio_only_badge_and_notification(self):
        origin = FixtureHandler.page_origin
        with sync_playwright() as playwright:
            context, worker, extension_id = open_with_extension(playwright, self.work / "profile_q", self.work / "downloads_q")
            try:
                worker.evaluate("() => chrome.storage.local.set({rangeChunk: 65536})")
                page = context.new_page()
                # HLS with two versions: the menu lists both; the lower one is downloaded.
                page.goto(origin + "quality.html", wait_until="networkidle")
                self.wait_for_capture(worker, origin + "quality.html", "multi/master.m3u8")
                menu = self.open_menu(page, page.locator("#player"))
                self.assertEqual(menu.all_inner_texts(), ["180p（最高）", "90p"])
                with context.expect_page() as opened:
                    menu.filter(has_text="90p").click()
                downloader = opened.value
                jobs = self.wait_jobs(worker, 1)
                self.assertEqual(jobs[0]["status"], "done", jobs[0])
                self.assertEqual(video_width(jobs[0]["output"]), 160)
                # Finished: ✓ on that tab's icon, and a notification.
                tab_id = worker.evaluate("async (url) => (await chrome.tabs.query({url}))[0].id", origin + "quality.html")
                self.assertEqual(worker.evaluate("(tabId) => chrome.action.getBadgeText({tabId})", tab_id), "✓")
                notes = worker.evaluate("() => chrome.notifications.getAll()")
                self.assertIn("shiliu:" + jobs[0]["id"], notes)

                # B站: audio only, and a lower quality by its site label.
                page.goto(origin + "bili_inline.html", wait_until="networkidle")
                self.wait_for_capture(worker, origin + "bili_inline.html", "v80.m4s")
                menu = self.open_menu(page, page.locator("#player"))
                self.assertEqual(menu.all_inner_texts(), ["1080P（最高）", "480P", "仅音频（m4a）"])
                menu.filter(has_text="仅音频").click()
                jobs = self.wait_jobs(worker, 2)
                menu = self.open_menu(page, page.locator("#player"))
                menu.filter(has_text="480P").click()
                jobs = self.wait_jobs(worker, 3)
                audio_job, low_job = jobs[1], jobs[2]
                self.assertEqual((audio_job["status"], low_job["status"]), ("done", "done"), jobs)
                self.assertEqual(probe(audio_job["output"])[1], {"audio"})
                self.assertEqual(video_width(low_job["output"]), 160)

                # Popup: MPD audio only through the selector; range-read track not listed.
                page.goto(origin + "dash.html", wait_until="networkidle")
                self.wait_for_capture(worker, origin + "dash.html", "media/dash_tl/manifest.mpd")
                tab_id = worker.evaluate("async (url) => (await chrome.tabs.query({url}))[0].id", origin + "dash.html")
                popup = context.new_page()
                popup.goto(f"chrome-extension://{extension_id}/popup.html?tabId={tab_id}")
                mpd = origin + "media/dash_tl/manifest.mpd"
                select = popup.locator(f'select[data-choice-for="{mpd}"]')
                expect(select).to_be_visible()
                select.select_option("audio")
                popup.locator(f'[data-save="{mpd}"]').click()
                jobs = self.wait_jobs(worker, 4)
                self.assertEqual(jobs[3]["status"], "done", jobs[3])
                self.assertEqual(probe(jobs[3]["output"])[1], {"audio"})
                self.assertAlmostEqual(probe(jobs[3]["output"])[0], 6, delta=0.3)
                expect(popup.locator(f'[data-save="{origin}media/dash_list/manifest-stream0.mp4"]')).to_have_count(0)
            finally:
                context.close()

    def test_no_picture_less_mp4_from_audio_tracks_or_h265(self):
        origin = FixtureHandler.page_origin
        page_url = origin + "silent.html"
        with sync_playwright() as playwright:
            context, worker, extension_id = open_with_extension(playwright, self.work / "profile_s", self.work / "downloads_s")
            try:
                page = context.new_page()
                page.goto(page_url)
                page.wait_for_function("document.body.dataset.flooded === '1' && document.querySelector('#player').duration === 6",
                                       timeout=60000)
                self.wait_for_capture(worker, page_url, "ad.mp4?n=169")
                state = worker.evaluate("""async (url) => { const [tab] = await chrome.tabs.query({url});
                    return (await chrome.storage.session.get(`tab:${tab.id}`))[`tab:${tab.id}`]; }""", page_url)
                urls = set(state["candidates"])
                # Over the limit, the ad files went first; the stream and its playlists stayed.
                self.assertEqual(len(urls), 150)
                for part in ("master.m3u8", "stream_0.m3u8", "stream_1.m3u8"):
                    self.assertIn(origin + "media/sep_ts/" + part, urls)
                self.assertEqual(state["candidates"][origin + "media/sep_ts/stream_1.m3u8"].get("trackOnly"), "audio")

                # The separate audio playlist is not offered as a video of its own.
                tab_id = worker.evaluate("async (url) => (await chrome.tabs.query({url}))[0].id", page_url)
                popup = context.new_page()
                popup.goto(f"chrome-extension://{extension_id}/popup.html?tabId={tab_id}")
                expect(popup.locator(f'[data-save="{origin}media/sep_ts/master.m3u8"]')).to_have_count(1)
                expect(popup.locator(f'[data-save="{origin}media/sep_ts/stream_1.m3u8"]')).to_have_count(0)

                # The button on the video downloads the master: picture and sound.
                with context.expect_page():
                    self.hover_and_click(page, page.locator("#player"))
                # Playwright saves downloads under random names: check the type Chrome recorded.
                saved_type = lambda job: worker.evaluate("async (id) => (await chrome.downloads.search({id}))[0].mime", job["downloadId"])
                jobs = self.wait_jobs(worker, 1)
                self.assertEqual(jobs[0]["url"], origin + "media/sep_ts/master.m3u8")
                self.assertEqual((jobs[0]["status"], saved_type(jobs[0])), ("done", "video/mp4"), jobs[0])
                self.assertEqual(probe(jobs[0]["output"])[1], {"video", "audio"})

                # An audio playlist seen without its master is saved as .m4a, with a note.
                lone = origin + "media/sep_cmaf/stream_1.m3u8"
                popup.locator(f'[data-save="{lone}"]').click()
                jobs = self.wait_jobs(worker, 2)
                self.assertEqual((jobs[1]["status"], saved_type(jobs[1])), ("done", "audio/mp4"), jobs[1])
                self.assertEqual(probe(jobs[1]["output"])[1], {"audio"})
                self.assertIn("只有声音", jobs[1]["message"])

                # H.265 in TS: mux.js would keep only the audio; the original TS is saved instead.
                if self.hevc:
                    popup.locator(f'[data-save="{origin}media/hevc/media.m3u8"]').click()
                    jobs = self.wait_jobs(worker, 3)
                    self.assertEqual((jobs[2]["status"], saved_type(jobs[2])), ("done", "video/mp2t"), jobs[2])
                    self.assertEqual(probe(jobs[2]["output"])[1], {"video", "audio"})
            finally:
                context.close()

    def test_mpd_parser_cases(self):
        """Run in an extension page: the parser uses the browser's DOMParser."""
        with sync_playwright() as playwright:
            context, _, extension_id = open_with_extension(playwright, self.work / "profile_mpd", self.work / "downloads_mpd")
            try:
                page = context.new_page()
                page.goto(f"chrome-extension://{extension_id}/downloader.html")
                result = page.evaluate(MPD_PARSER_CHECKS)
                self.assertEqual(result, "ok", result)
            finally:
                context.close()

    @unittest.skipUnless(shutil.which("openssl"), "需要 openssl 生成本地测试证书")
    def test_youtube_button_hands_the_hovered_video_to_the_desktop_app(self):
        certs = self.work / "certs"
        certs.mkdir(exist_ok=True)
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
                        "-keyout", str(certs / "key.pem"), "-out", str(certs / "cert.pem"),
                        "-subj", "/CN=www.youtube.com", "-addext", "subjectAltName=DNS:www.youtube.com"],
                       check=True, capture_output=True, timeout=60)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(certs / "cert.pem", certs / "key.pem")
        fake = http.server.ThreadingHTTPServer(("127.0.0.1", 0), YouTubeHandler)
        fake.socket = tls.wrap_socket(fake.socket, server_side=True)
        threading.Thread(target=fake.serve_forever, daemon=True).start()
        workbench = http.server.ThreadingHTTPServer(("127.0.0.1", 0), WorkbenchStub)
        threading.Thread(target=workbench.serve_forever, daemon=True).start()
        workbench_url = f"http://127.0.0.1:{workbench.server_port}/"
        try:
            with sync_playwright() as playwright:
                context, worker, _ = open_with_extension(
                    playwright, self.work / "profile_yt", self.work / "downloads_yt",
                    args=[f"--host-resolver-rules=MAP www.youtube.com 127.0.0.1:{fake.server_port}",
                          "--ignore-certificate-errors"])
                try:
                    page = context.new_page()
                    page.goto("https://www.youtube.com/watch?v=abcdefghijk")
                    main = page.locator("#movie_player video")
                    button = page.locator("shiliu-overlay").locator(".dl")
                    box = main.bounding_box()
                    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
                    expect(button).to_have_text("交给电脑下载")

                    # Workbench not running: say so, and do not offer the same hand-off again.
                    worker.evaluate("(url) => chrome.storage.local.set({localApp: url})", f"http://127.0.0.1:{free_port()}/")
                    button.click()
                    panel = page.locator("shiliu-overlay").locator(".panel")
                    expect(panel).to_contain_text("start_web.cmd")
                    expect(page.locator("shiliu-overlay").locator(".pc")).to_be_hidden()
                    page.locator("shiliu-overlay").locator(".close").click()

                    # Running: the workbench opens with this exact video in its address.
                    worker.evaluate("(url) => chrome.storage.local.set({localApp: url})", workbench_url)
                    for target, expected in ((main, "abcdefghijk"), (page.locator(".related video"), "zyxwvutsrqp")):
                        box = target.bounding_box()
                        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
                        with context.expect_page() as opened:
                            button.click()
                        expect(button).to_have_text("已交给电脑")
                        tab = opened.value
                        tab.wait_for_load_state()
                        self.assertEqual(tab.url, workbench_url + "#url=" + urllib.parse.quote(
                            "https://www.youtube.com/watch?v=" + expected, safe=""))
                finally:
                    context.close()
        finally:
            fake.shutdown()
            fake.server_close()
            workbench.shutdown()
            workbench.server_close()

    def test_bilibili_dash_pair_from_page_data_and_api(self):
        origin = FixtureHandler.page_origin
        with sync_playwright() as playwright:
            context, worker, _ = open_with_extension(playwright, self.work / "profile_bili", self.work / "downloads_bili")
            try:
                # Small chunks so each track is read in several closed ranges.
                worker.evaluate("() => chrome.storage.local.set({rangeChunk: 65536})")
                page = context.new_page()
                errors = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                downloader = None
                for path in ("bili_inline.html", "bili_api.html"):
                    page.goto(origin + path, wait_until="networkidle")
                    self.wait_for_capture(worker, origin + path, "v80.m4s")
                    if downloader is None:
                        with context.expect_page() as opened:
                            self.hover_and_click(page, page.locator("#player"))
                        downloader = opened.value
                    else:
                        self.hover_and_click(page, page.locator("#player"))
                try:
                    expect(downloader.locator('.job[data-status="done"]')).to_have_count(2, timeout=90000)
                except AssertionError:
                    self.fail("\n\n".join(downloader.locator(".job").all_inner_texts()))
                jobs = downloader.locator(".job").evaluate_all(
                    "items => items.map(i => [i.querySelector('.job-title').textContent, i.dataset.output])")
                self.assertEqual(sorted(title for title, _ in jobs), ["接口数据", "页面内数据"])
                for title, output in jobs:
                    info = json.loads(subprocess.check_output([
                        "ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type,width",
                        "-of", "json", output], timeout=30))
                    self.assertEqual({s["codec_type"] for s in info["streams"]}, {"video", "audio"}, title)
                    self.assertEqual([s["width"] for s in info["streams"] if s["codec_type"] == "video"], [320], title)
                    self.assertEqual(round(float(info["format"]["duration"])), 8, title)
                    decoded = subprocess.run(["ffmpeg", "-v", "error", "-xerror", "-i", output, "-f", "null", "-"],
                                             capture_output=True, timeout=60)
                    self.assertEqual(decoded.returncode, 0, decoded.stderr.decode("utf-8", "replace"))
                self.assertEqual(errors, [])
            finally:
                context.close()


if __name__ == "__main__":
    unittest.main()
