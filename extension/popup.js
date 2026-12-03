"use strict";
const $ = (selector) => document.querySelector(selector);
const DEFAULT_LOCAL_APP = "http://127.0.0.1:8765/";
const kindLabel = {hls: "HLS", file: "文件", dash: "DASH", split: "音视频分离"};
let pageUrl = "";
const queued = new Set();
let showAll = false;

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
}
function bytes(value) {
  if (!value) return "";
  const units = ["B", "KB", "MB", "GB"];
  let n = value, i = 0;
  while (n >= 1024 && i < 3) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}
function clock(seconds) {
  if (!seconds) return "";
  const s = Math.round(seconds);
  return s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`
    : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
function shortUrl(url) {
  try { const u = new URL(url); return u.hostname + (u.pathname.length > 40 ? u.pathname.slice(0, 18) + "…" + u.pathname.slice(-18) : u.pathname); }
  catch { return url; }
}

async function currentTabId() {
  const fromQuery = Number(new URLSearchParams(location.search).get("tabId"));
  if (fromQuery) return fromQuery;
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  return tab?.id;
}

let lastSignature = "";

function render(data, tabId) {
  pageUrl = data.pageUrl || "";
  // Rebuild only when something changed, so a click is never lost to a refresh.
  const signature = JSON.stringify([data.title, data.notes, data.items, [...queued], showAll]);
  if (signature === lastSignature) return;
  lastSignature = signature;
  $("#page-title").textContent = data.title || pageUrl || "当前网页";
  $("#notes").innerHTML = (data.notes || []).map((note) => `<div class="note">${escapeHTML(note)}</div>`).join("");
  // Show what belongs to the video being watched; everything else stays behind "显示全部".
  const all = data.items || [];
  const strong = all.filter((item) => item.score >= 600);
  const relevant = strong.length ? strong : all.filter((item) => item.score > 0);
  const items = showAll ? all.slice(0, 40) : (relevant.length ? relevant : all).slice(0, 8);
  $("#empty").hidden = all.length > 0;
  const more = $("#show-all");
  more.hidden = showAll || items.length >= all.length;
  more.textContent = `显示全部 ${all.length} 项`;
  $("#candidates").innerHTML = items.map((item, index) => {
    const meta = [kindLabel[item.kind] || item.kind, item.quality,
      clock(item.manifest?.duration || item.duration), bytes(item.size)].filter(Boolean).join(" · ");
    const canSave = ["hls", "file", "split", "dash"].includes(item.kind);
    const options = item.options || [];
    const choose = canSave && !queued.has(item.url) && (options.length > 1)
      ? `<select data-choice-for="${escapeHTML(item.url)}" title="选择画质或只下载音频">${options.map((o) =>
        `<option value="${escapeHTML(o.key)}">${escapeHTML(o.label)}</option>`).join("")}</select>` : "";
    return `<li class="candidate ${index === 0 ? "best" : ""}" data-kind="${item.kind}">
      <div class="candidate-main">
        <div class="candidate-title">${index === 0 ? '<span class="tag good">推荐</span>' : ""}${escapeHTML(item.title ? item.title.slice(0, 60) : shortUrl(item.url))}</div>
        <div class="muted small">${escapeHTML(meta)}${item.why?.length ? " · " + escapeHTML(item.why.join("，")) : ""}</div>
        <div class="muted small url" title="${escapeHTML(item.url)}">${escapeHTML(shortUrl(item.url))}</div>
      </div>
      ${choose}${canSave ? (queued.has(item.url) ? `<button class="primary" disabled>已加入</button>` : `<button class="primary" data-save="${escapeHTML(item.url)}">下载</button>`) : `<span class="muted small">暂不支持</span>`}
    </li>`;
  }).join("");
  for (const button of document.querySelectorAll("[data-save]")) {
    button.addEventListener("click", async () => {
      button.disabled = true;
      const select = [...document.querySelectorAll("select[data-choice-for]")].find((s) => s.dataset.choiceFor === button.dataset.save);
      const result = await chrome.runtime.sendMessage({type: "download", tabId, url: button.dataset.save, choice: select ? select.value : ""});
      if (!result?.ok) {
        button.disabled = false;
        $("#notes").insertAdjacentHTML("afterbegin", `<div class="note error">${escapeHTML(result?.error || "未能加入下载队列。")}</div>`);
      } else {
        queued.add(button.dataset.save);
        button.textContent = "已加入";
      }
    });
  }
}

async function refresh(tabId) {
  const data = await chrome.runtime.sendMessage({type: "list", tabId});
  if (!data?.ok) throw new Error(data?.error || "无法读取当前网页。");
  render(data, tabId);
}

$("#show-all").addEventListener("click", () => { showAll = true; refresh(currentTab).catch(() => {}); });

let currentTab = null;
$("#send-pc").addEventListener("click", () => {
  if (!/^https?:/i.test(pageUrl)) return;
  // The local workbench only accepts its own page; the user confirms there.
  chrome.storage.local.get("localApp").then(({localApp}) => {
    const base = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/$/.test(localApp || "") ? localApp : DEFAULT_LOCAL_APP;
    chrome.tabs.create({url: base + "#url=" + encodeURIComponent(pageUrl)});
  });
});

(async () => {
  const tabId = await currentTabId();
  currentTab = tabId;
  try {
    await refresh(tabId);
    setInterval(() => refresh(tabId).catch(() => {}), 2000);
  } catch (error) {
    $("#page-title").textContent = error.message;
  }
})();
