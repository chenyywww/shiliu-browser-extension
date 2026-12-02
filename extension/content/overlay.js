// A "下载" button that appears over the video under the pointer.
// The button belongs to that one <video>, so pages with many videos
// (feeds, ads) download exactly what the user pointed at.
(() => {
  "use strict";
  if (globalThis.__shiliuOverlay) return;
  globalThis.__shiliuOverlay = true;

  const MIN_WIDTH = 160;
  const MIN_HEIGHT = 90;
  const ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m-5-5 5 5 5-5M5 19h14"/></svg>';

  let host = null;
  let wrap = null;
  let button = null;
  let label = null;
  let panel = null;
  let current = null;
  let pointer = {x: -1, y: -1};
  let scheduled = 0;
  let hideTimer = 0;
  let busy = false;
  let panelOpen = false;

  function build() {
    host = document.createElement("shiliu-overlay");
    host.style.cssText = "all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;";
    const root = host.attachShadow({mode: "open"});
    root.innerHTML = `<style>
      :host { all: initial; }
      .wrap { position: fixed; display: flex; flex-direction: column; align-items: flex-end; gap: 6px;
        pointer-events: auto; font: 13px/1.4 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }
      .wrap[hidden] { display: none; }
      button { font: inherit; cursor: pointer; border: 0; }
      .dl { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px 6px 9px; border-radius: 999px;
        background: rgba(20, 24, 33, .82); color: #fff; box-shadow: 0 2px 10px rgba(0,0,0,.35);
        backdrop-filter: blur(6px); transition: background .15s; }
      .dl:hover { background: #2f5bd3; }
      .dl[data-state="busy"] { opacity: .8; cursor: progress; }
      .dl[data-state="done"] { background: #1f7a5c; }
      .dl svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 2.2;
        stroke-linecap: round; stroke-linejoin: round; }
      .panel { max-width: 280px; padding: 10px 12px; border-radius: 10px; background: #fff; color: #172033;
        box-shadow: 0 6px 24px rgba(0,0,0,.3); }
      .panel[hidden] { display: none; }
      .panel p { margin: 0 0 8px; white-space: pre-wrap; }
      .row { display: flex; gap: 6px; justify-content: flex-end; }
      .row button { padding: 4px 10px; border-radius: 6px; background: #eef1f7; color: #172033; }
      .row .pc { background: #2f5bd3; color: #fff; }
    </style>
    <div class="wrap" hidden>
      <button class="dl" type="button" data-state="idle">${ICON}<span>下载</span></button>
      <div class="panel" role="alert" hidden><p></p><div class="row">
        <button class="pc" type="button">交给电脑上的拾流</button><button class="close" type="button">关闭</button></div></div>
    </div>`;
    wrap = root.querySelector(".wrap");
    button = root.querySelector(".dl");
    label = button.querySelector("span");
    panel = root.querySelector(".panel");
    // Keep the page's own click/drag handlers (e.g. "open post") from reacting.
    for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick"]) {
      wrap.addEventListener(type, (event) => event.stopPropagation());
    }
    button.addEventListener("click", download);
    root.querySelector(".pc").addEventListener("click", sendToPc);
    root.querySelector(".close").addEventListener("click", (event) => {
      if (event.isTrusted) closePanel();
    });
    attach();
  }

  // In element fullscreen only the fullscreen subtree is shown.
  function attach() {
    const full = document.fullscreenElement;
    const parent = full && full.tagName !== "VIDEO" ? full : document.documentElement;
    if (parent && host.parentNode !== parent) parent.appendChild(host);
  }

  // YouTube goes to the desktop 拾流 (yt-dlp); say so on the button itself.
  const youtube = () => globalThis.ShiliuVideo.isYouTubePage();
  const idleText = () => (youtube() ? "交给电脑下载" : "下载");

  function setState(state, text) {
    button.dataset.state = state;
    label.textContent = text;
    button.title = youtube() ? "YouTube 由电脑上的拾流下载：打开工作台并填好这个视频的地址" : "用拾流下载这个视频";
  }

  function showPanel(message, offerPc = true) {
    panel.querySelector("p").textContent = message;
    panel.querySelector(".pc").hidden = !offerPc;
    panel.hidden = false;
    panelOpen = true;
  }

  function closePanel() {
    panel.hidden = true;
    panelOpen = false;
    schedule();
  }

  function videoAt(x, y) {
    let best = null;
    let bestArea = Infinity;
    for (const video of document.querySelectorAll("video")) {
      const rect = video.getBoundingClientRect();
      if (rect.width < MIN_WIDTH || rect.height < MIN_HEIGHT) continue;
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
      if (getComputedStyle(video).visibility === "hidden") continue;
      // Nested players: the smallest video containing the pointer is the one in front.
      const area = rect.width * rect.height;
      if (area < bestArea) { best = video; bestArea = area; }
    }
    return best;
  }

  function overButton(x, y) {
    if (!wrap || wrap.hidden) return false;
    const rect = wrap.getBoundingClientRect();
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }

  function schedule() {
    if (!scheduled) scheduled = requestAnimationFrame(update);
  }

  function hide() {
    if (wrap) wrap.hidden = true;
    current = null;
  }

  function update() {
    scheduled = 0;
    const found = videoAt(pointer.x, pointer.y);
    const stay = () => busy || panelOpen || overButton(pointer.x, pointer.y);
    if (found) {
      clearTimeout(hideTimer);
      hideTimer = 0;
      if (found !== current && !busy) {
        current = found;
        if (host) setState("idle", idleText());
        if (panelOpen) closePanel();
      }
    } else if (current && !stay() && !hideTimer) {
      // Short grace period so the pointer can travel onto the button.
      hideTimer = setTimeout(() => {
        hideTimer = 0;
        if (!videoAt(pointer.x, pointer.y) && !stay()) hide();
      }, 400);
    }
    if (current && !current.isConnected) hide();
    if (!current) return;
    if (!host) { build(); setState("idle", idleText()); }
    attach();
    const rect = current.getBoundingClientRect();
    wrap.hidden = false;
    const width = wrap.offsetWidth;
    const right = Math.min(rect.right, window.innerWidth);
    const top = Math.max(rect.top, 0);
    wrap.style.left = `${Math.max(0, right - width - 10)}px`;
    wrap.style.top = `${top + 10}px`;
  }

  async function download(event) {
    event.preventDefault();
    // Only a real user click may start a download; page scripts can reach this open shadow root.
    if (!event.isTrusted || busy || !current) return;
    busy = true;
    if (panelOpen) closePanel();
    setState("busy", youtube() ? "正在连接电脑…" : "正在查找…");
    let result;
    try {
      result = await chrome.runtime.sendMessage({
        type: "downloadVideo", frame: location.href, video: globalThis.ShiliuVideo.describeVideo(current),
      });
    } catch {
      result = {ok: false, error: "扩展刚刚更新过，请刷新这个网页后再试。"};
    }
    busy = false;
    if (result?.ok) {
      setState("done", result.handoff ? "已交给电脑" : "已加入下载");
      setTimeout(() => { if (button.dataset.state === "done") setState("idle", idleText()); }, 2500);
    } else {
      setState("idle", idleText());
      showPanel(result?.error || "没有找到这个视频的下载地址。", !result?.youtube);
    }
    schedule();
  }

  async function sendToPc(event) {
    event.preventDefault();
    if (!event.isTrusted) return;
    let result;
    try {
      result = await chrome.runtime.sendMessage({type: "sendToPc"});
    } catch {
      result = {ok: false, error: "扩展刚刚更新过，请刷新这个网页后再试。"};
    }
    if (result?.ok) closePanel();
    else showPanel(result?.error || "没能打开电脑上的拾流。", false);
  }

  document.addEventListener("pointermove", (event) => {
    pointer = {x: event.clientX, y: event.clientY};
    schedule();
  }, {capture: true, passive: true});
  document.addEventListener("pointerleave", () => { pointer = {x: -1, y: -1}; schedule(); }, true);
  window.addEventListener("scroll", schedule, {capture: true, passive: true});
  window.addEventListener("resize", schedule, {passive: true});
  document.addEventListener("fullscreenchange", () => { if (host) attach(); schedule(); });
})();
