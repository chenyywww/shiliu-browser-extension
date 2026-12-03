# Shiliu Browser Extension

[简体中文](README.md) · English · [Technical design (Chinese)](docs/architecture.md) · [Changelog](CHANGELOG.md)

Download the video you are watching. Point at a video and click **下载** (Download) in its corner.
Detection, downloading, decryption and audio/video merging all happen inside the browser. You do not need Python, FFmpeg or any other program.

This is the companion extension to [shiliu-downloader](https://github.com/chenyywww/shiliu-downloader), developed and released separately. For sites the extension does not handle (such as YouTube), it hands the video over to the desktop app.

> Version 0.3.0 targets Chrome / Edge (Manifest V3). A Safari port (including iOS) is planned.

## Features

- **Per-video button**: the Download button belongs to the video under the pointer. On feeds with many videos and ads (e.g. X), you get exactly the one you pointed at.
- **Your own browser session**: you download whatever quality your logged-in account can watch. You never need to export cookies.
- **Formats**:
  - Plain files (MP4, WebM).
  - HLS, including AES-128, fMP4 segments (`EXT-X-MAP`), byte-range segments and segments disguised with a prefix.
  - HLS with a separate audio rendition, merged into one file.
  - Bilibili DASH (`.m4s` pairs): top quality, H.264 preferred.
  - Standard `.mpd` DASH: SegmentTemplate (with or without a timeline), SegmentList (including byte ranges of one file) and SegmentBase; video and audio merged into one MP4.
- **MP4 output**: TS segments are converted to MP4 in the browser and the real duration is written into the file. Before saving, the browser reads the result and checks its duration; if it does not match, saving stops so you never keep a truncated video.
- **Quality and audio only**: the ▾ next to the button lists other qualities (720p, 480p …) and an audio-only download (`.m4a`) when the audio comes as its own track (Bilibili, DASH, HLS with separate audio).
- **Progress and notification**: the toolbar icon shows the percentage while downloading, then ✓ and a system notification; clicking it opens the folder.
- **Popup fallback**: lists detected addresses, each with a quality selector. Single tracks a player reads by byte range are not listed.
- **Hand-off**: opens the local shiliu workbench (`http://127.0.0.1:8765/#url=…`). You confirm the task there; the extension never bypasses the workbench's checks.

## Support

| Site or type | How | Verified |
|---|---|---|
| Plain `<video>`, HLS sites | Media the page actually requests | Real sites |
| HLS with separate audio | Both tracks downloaded, then merged | Real sites |
| X / Twitter | MP4 variants from post data, matched by the media id in the poster image | Real site |
| Bilibili | Playback data (`__playinfo__` or the `playurl` API); byte-range reads; backup servers on refusal | Real site |
| Douyin | Work data matched by work id | Real site (logged out) |
| YouTube | Hand-off to desktop shiliu (yt-dlp) | Simulated locally |
| Standard `.mpd` DASH | Parse the manifest, pick top video (H.264 first) and best audio, merge into one MP4 | Real samples in the dash.js player, plus five local layouts |
| Live streams, DRM, multi-Period MPDs, WebM-only MPDs | Not supported | — |
| H.265 (HEVC) video in TS segments | Saved as the original `.ts` (the browser cannot convert it); play it in VLC or PotPlayer | Local test |

## Install (developer mode)

1. Download this repository (ZIP or `git clone`).
2. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
3. Click **Load unpacked** and choose the **`extension`** folder.
4. Optionally pin the icon from the puzzle-piece menu.

Files are saved to `拾流/` in the browser's download folder. Keep the download tab open until jobs finish.

## Privacy

The extension talks only to the video's own servers and to your local workbench at `127.0.0.1`. It collects and sends no usage data, and has no analytics, ads or remote configuration. Detected addresses live in session storage and are cleared when the browser closes. The in-page button responds only to genuine user clicks.

## Responsible use

Download only content you have the right to keep, and follow each site's terms and your local law. The extension does not remove DRM. The Chrome Web Store forbids YouTube downloaders, so YouTube is hand-off only. The extension is meant to be installed in developer mode.

## Tests

```powershell
npm test                                          # Node checks, no dependencies
pip install playwright
python -X utf8 -m unittest discover -s tests -v   # End-to-end in Chrome (needs FFmpeg)
```

The end-to-end tests load the extension through CDP (`Extensions.loadUnpacked`), because Chrome 137+ ignores `--load-extension`. They then exercise every download path against locally generated media, including:

- a Bilibili-like server that accepts only closed byte ranges and refuses partway through, forcing backup servers;
- a simulated www.youtube.com behind a self-signed certificate.

Every output is checked with ffprobe.

## License

MIT, see [LICENSE](LICENSE). Third-party components: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
