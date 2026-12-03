# Third-party notices / 第三方许可

The MIT license in `LICENSE` covers this project's own code. Bundled third-party code keeps its own license.

本项目自有代码采用 `LICENSE` 中的 MIT 许可；随附的第三方代码保留其原有许可。

## mux.js

- File / 文件: `extension/vendor/mux.min.js`
- Version / 版本: 7.1.1 (release build, unmodified / 官方发布文件，未修改)
- Project / 项目: https://github.com/videojs/mux.js
- License / 许可: Apache License 2.0, full text in `extension/vendor/mux.js.LICENSE`
- Use / 用途: converting MPEG-TS segments to fragmented MP4 in the browser / 在浏览器内把 TS 分段转换为分片 MP4

## Open Video Downloader (MPD parser)

- File / 文件: `extension/lib/dash.js` (adapted, with changes listed in the file header / 改编，改动见文件开头)
- Project / 项目: https://github.com/cdnewl/OpenVideoDownloader
- License / 许可: MIT

```
MIT License

Copyright (c) 2026 Open Video Downloader contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Reference implementations / 参考实现

Parts of the site handling follow the behaviour of [shiliu-downloader](https://github.com/chenyywww/shiliu-downloader) (MIT) and of the Bilibili extractor in [yt-dlp](https://github.com/yt-dlp/yt-dlp) (Unlicense). No code from yt-dlp is included; the format-selection rules were re-implemented in JavaScript.

部分站点处理逻辑参照了 shiliu-downloader（MIT）以及 yt-dlp（Unlicense）中 B站解析器的行为；未包含 yt-dlp 的代码，格式选择规则用 JavaScript 重新实现。
