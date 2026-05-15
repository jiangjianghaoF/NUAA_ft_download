const state = {
  captures: new Map(),
  failures: [],
  batchRunning: false,
  status: "就绪",
  currentDownloadStates: new Map(),
  requestedDownloadKeys: new Set(),
  completedDownloadKeys: new Set(),
  selectedCaptureKeys: new Set(),
  activeProbe: null
};

const MP4_PATTERN = /\.mp4(?:[?#]|$)/i;
const isTopFrame = window.top === window;

function sendRuntimeMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: true });
    });
  });
}

function sanitizeName(value, fallback = "video") {
  return String(value || fallback)
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || fallback;
}

function compactText(value) {
  return String(value || "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseLessonInfo(text) {
  const normalized = compactText(text);
  const lessonMatch = normalized.match(/第\s*\d+\s*周\s*[-－—]\s*周[一二三四五六日天]\s*第\s*\d+\s*节/);
  if (!lessonMatch) {
    return null;
  }

  const lesson = lessonMatch[0]
    .replace(/\s+/g, "")
    .replace(/[－—]/g, "-")
    .replace(/-/g, " - ")
    .replace(/(周[一二三四五六日天])第/g, "$1 第");
  const dateMatch = normalized.match(/20\d{2}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}/);
  const roomMatch = normalized.match(/20\d{2}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}\s+([A-Za-z][A-Za-z0-9-]*)/);
  const rowMatch = normalized.match(/^(\d{1,3})(?=\s*第\s*\d+\s*周)/);
  const parts = [lesson];

  if (dateMatch) {
    parts.push(dateMatch[0].replace(":", "."));
  }
  if (roomMatch) {
    parts.push(roomMatch[1]);
  }

  return {
    rowNumber: rowMatch ? Number(rowMatch[1]) : null,
    lesson,
    date: dateMatch?.[0] || "",
    room: roomMatch?.[1] || "",
    filenameTitle: sanitizeName(parts.join(" "), lesson)
  };
}

function isMp4Url(url) {
  return typeof url === "string" && MP4_PATTERN.test(url);
}

function resourceKeyFromUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return String(url || "").split(/[?#]/)[0];
  }
}

function isGenericTitle(title) {
  const normalized = compactText(title);
  if (!normalized) {
    return true;
  }

  const courseTitle = getCourseTitle();
  return normalized === "video"
    || normalized === compactText(document.title)
    || normalized === compactText(courseTitle)
    || normalized.includes("课程回放");
}

function getCourseTitle() {
  const candidates = [
    document.querySelector("h1"),
    document.querySelector(".course-title"),
    document.querySelector("[class*='course'][class*='title']"),
    document.querySelector("[class*='title']")
  ];

  for (const candidate of candidates) {
    const text = candidate?.textContent?.trim();
    if (text && text.length <= 80) {
      return sanitizeName(text, "NUAA课程回放");
    }
  }

  return sanitizeName(document.title || "NUAA课程回放", "NUAA课程回放");
}

function upsertCapture(payload) {
  if (!isMp4Url(payload?.url)) {
    return false;
  }

  const key = payload.key || resourceKeyFromUrl(payload.url);
  const isNewCapture = !state.captures.has(key);
  const existing = state.captures.get(key) || {};
  const probe = state.activeProbe;
  const probeMatches = Boolean(probe);
  const payloadTitle = isGenericTitle(payload.title) ? "" : payload.title;
  const existingIsGeneric = isGenericTitle(existing.title);
  const shouldReplaceTitle = probeMatches || !existing.title || existingIsGeneric || !existing.ordinal;
  const title = shouldReplaceTitle ? (probeMatches ? probe.title : (payloadTitle || guessTitleFromPage())) : existing.title;
  const ordinal = probeMatches ? (probe.displayOrdinal || probe.ordinal) : payload.ordinal;

  state.captures.set(key, {
    ...existing,
    ...payload,
    key,
    url: payload.url,
    title: sanitizeName(title || existing.title || guessTitleFromPage(), "video"),
    courseTitle: sanitizeName(payload.courseTitle || existing.courseTitle || getCourseTitle(), "NUAA课程回放"),
    pageUrl: payload.pageUrl || location.href,
    ordinal: ordinal || existing.ordinal,
    detectedAt: payload.detectedAt || Date.now()
  });
  if (isNewCapture) {
    state.selectedCaptureKeys.add(key);
  }
  renderPanel();
  return true;
}

function guessTitleFromPage() {
  const activeSelectors = [
    ".active",
    ".selected",
    ".current",
    "[aria-current='page']",
    "[class*='active']",
    "[class*='selected']",
    "[class*='current']"
  ];

  const elements = activeSelectors.flatMap((selector) => Array.from(document.querySelectorAll(selector)));
  for (const selector of activeSelectors) {
    const element = document.querySelector(selector);
    const lessonInfo = parseLessonInfo(element?.textContent);
    if (lessonInfo) {
      return lessonInfo.filenameTitle;
    }
  }

  for (const element of elements) {
    const text = compactText(element?.textContent);
    const lessonInfo = parseLessonInfo(text);
    if (lessonInfo) {
      return lessonInfo.filenameTitle;
    }
  }

  return document.title || "video";
}

function injectHook() {
  const script = document.createElement("script");
  script.src = chrome.runtime.getURL("src/page-hook.js");
  script.async = false;
  script.onload = () => script.remove();
  (document.head || document.documentElement).appendChild(script);
}

function requestPageScan() {
  window.postMessage({ type: "NUAA_REPLAY_SCAN" }, location.origin);
}

async function syncBackgroundCaptures() {
  const result = await sendRuntimeMessage({ type: "NUAA_REPLAY_GET_CAPTURES" });
  if (result?.captures?.length) {
    for (const capture of result.captures) {
      upsertCapture(capture);
    }
  }
}

function scanStaticMp4Links(options = {}) {
  const found = [];
  for (const element of document.querySelectorAll("a[href*='.mp4'], video, source")) {
    const url = element.href || element.currentSrc || element.src;
    if (isMp4Url(url)) {
      const payload = {
        url,
        source: "content-scan",
        title: element.textContent?.trim() || element.getAttribute("title") || guessTitleFromPage(),
        courseTitle: getCourseTitle(),
        pageUrl: location.href
      };
      found.push(payload);
      upsertCapture(payload);
      sendRuntimeMessage({ type: "NUAA_REPLAY_CAPTURE", payload });
    }
  }
  requestPageScan();
  if (options.showStatus !== false && isTopFrame) {
    setStatus(`扫描完成，当前捕获 ${state.captures.size} 个视频`);
  }
  return found;
}

function extractLessonTitle(element) {
  const titleLike = element.getAttribute("title") || element.getAttribute("aria-label") || element.textContent || "";
  const lessonInfo = parseLessonInfo(titleLike);
  if (lessonInfo) {
    return lessonInfo.filenameTitle;
  }

  return compactText(titleLike)
    .replace(/^(播放|观看|回放|查看)\s*/i, "")
    .trim();
}

function getLessonOrdinal(element, fallback) {
  const lessonInfo = parseLessonInfo(element.textContent);
  if (lessonInfo?.rowNumber) {
    return lessonInfo.rowNumber;
  }
  return fallback;
}

function hasActionableChild(element) {
  return Boolean(element.querySelector("a[href], button, [role='button'], [onclick], [tabindex]"));
}

function collectLessonCandidates() {
  const selector = [
    "a[href]",
    "button",
    "[role='button']",
    "[onclick]",
    "[tabindex]",
    "[class*='lesson']",
    "[class*='chapter']",
    "[class*='section']",
    "[class*='video']",
    "[class*='play']"
  ].join(", ");
  const clickable = Array.from(document.querySelectorAll(selector));
  const candidates = [];
  const seen = new Set();

  for (const element of clickable) {
    if (!(element instanceof HTMLElement)) {
      continue;
    }
    if (element.closest("#nuaa-replay-downloader-panel")) {
      continue;
    }
    if (!["A", "BUTTON"].includes(element.tagName) && hasActionableChild(element)) {
      continue;
    }

    const rect = element.getBoundingClientRect();
    const text = extractLessonTitle(element);
    const href = element instanceof HTMLAnchorElement ? element.href : "";
    const className = typeof element.className === "string" ? element.className : "";

    if (!text || text.length > 120) {
      continue;
    }
    if (rect.width === 0 && rect.height === 0) {
      continue;
    }
    if (rect.width > Math.max(900, window.innerWidth * 0.85) && text.length > 50) {
      continue;
    }

    const looksLikeLesson = /课|节|章|讲|回放|视频|播放|lesson|chapter|section|video|play|\d{1,3}/i.test(`${text} ${href} ${className}`);
    if (!looksLikeLesson) {
      continue;
    }

    const key = href ? new URL(href, location.href).href : text;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    candidates.push({
      element,
      title: sanitizeName(text, `第${candidates.length + 1}节`),
      href,
      lessonKey: key,
      ordinal: candidates.length + 1,
      displayOrdinal: getLessonOrdinal(element, candidates.length + 1)
    });
  }

  return candidates.slice(0, 200);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForNewCapture(beforeUrls, timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    requestPageScan();
    await syncBackgroundCaptures();
    const next = Array.from(state.captures.values()).find((item) => !beforeUrls.has(item.url));
    if (next) {
      return next;
    }
    await delay(500);
  }
  return null;
}

function canProbeWithIframe(candidate) {
  if (!candidate.href) {
    return false;
  }
  try {
    const url = new URL(candidate.href);
    return url.origin === location.origin && url.href !== location.href;
  } catch {
    return false;
  }
}

async function probeCandidate(candidate, beforeUrls) {
  if (!canProbeWithIframe(candidate)) {
    try {
      candidate.element.scrollIntoView({ block: "center", inline: "center", behavior: "auto" });
      await delay(150);
      candidate.element.click();
    } catch (error) {
      return {
        ok: false,
        error: `无法点击章节: ${error?.message || error}`
      };
    }
    return {
      ok: true,
      captured: await waitForNewCapture(beforeUrls, 10000)
    };
  }

  const frame = document.createElement("iframe");
  frame.src = candidate.href;
  frame.hidden = true;
  frame.style.cssText = "position:fixed;width:1px;height:1px;left:-9999px;top:-9999px;border:0;";
  document.documentElement.appendChild(frame);

  try {
    const captured = await waitForNewCapture(beforeUrls, 12000);
    return { ok: true, captured };
  } finally {
    frame.remove();
  }
}

async function batchProbeAndDownload() {
  if (state.batchRunning) {
    return;
  }

  state.batchRunning = true;
  state.failures = [];
  renderPanel();

  const candidates = collectLessonCandidates();
  if (candidates.length === 0) {
    setStatus("没有找到可探测的课程/章节入口，请先进入课程目录页");
    state.batchRunning = false;
    renderPanel();
    return;
  }

  setStatus(`找到 ${candidates.length} 个候选章节，开始逐个探测`);
  const discovered = [];
  const discoveredKeys = new Set();

  for (let index = 0; index < candidates.length; index += 1) {
    if (!state.batchRunning) {
      break;
    }

    const candidate = candidates[index];
    const beforeUrls = new Set(state.captures.keys());
    setStatus(`探测 ${index + 1}/${candidates.length}: ${candidate.title}`);
    state.activeProbe = {
      ...candidate,
      ordinal: index + 1,
      displayOrdinal: candidate.displayOrdinal || index + 1
    };

    let probeResult;
    try {
      probeResult = await probeCandidate(candidate, beforeUrls);
    } catch (error) {
      probeResult = {
        ok: false,
        error: error?.message || String(error)
      };
    } finally {
      state.activeProbe = null;
    }
    if (!probeResult.ok) {
      state.failures.push({
        title: candidate.title,
        error: probeResult.error
      });
      renderPanel();
      continue;
    }

    const captured = probeResult.captured;
    if (!captured) {
      state.failures.push({
        title: candidate.title,
        error: "10秒内未捕获 MP4 请求"
      });
      renderPanel();
      continue;
    }

    captured.title = candidate.title || captured.title;
    captured.ordinal = candidate.displayOrdinal || index + 1;
    captured.lessonKey = candidate.lessonKey;
    captured.key = captured.key || resourceKeyFromUrl(captured.url);
    state.captures.set(captured.key, captured);

    if (discoveredKeys.has(captured.key)) {
      setStatus(`跳过重复视频：${candidate.title}`);
    } else {
      discoveredKeys.add(captured.key);
      discovered.push(captured);
      await requestDownloads([captured], "批量下载");
    }
    await delay(700);
  }

  state.batchRunning = false;
  setStatus(`批量探测结束：发现 ${discovered.length} 个视频，失败 ${state.failures.length} 项`);
  renderPanel();
}

function uniqueDownloadItems(items, includeAlreadyRequested = false) {
  const unique = new Map();
  for (const item of items) {
    if (!isMp4Url(item?.url)) {
      continue;
    }

    const key = item.key || resourceKeyFromUrl(item.url);
    if (!includeAlreadyRequested && state.requestedDownloadKeys.has(key)) {
      continue;
    }

    unique.set(key, {
      ...item,
      key
    });
  }

  return Array.from(unique.values()).map((item, index) => ({
    ...item,
    ordinal: item.ordinal || index + 1
  }));
}

async function requestDownloads(items, label = "下载") {
  const uniqueItems = uniqueDownloadItems(items);
  if (uniqueItems.length === 0) {
    setStatus("没有新的待下载视频");
    return { ok: true, queued: [], skipped: [] };
  }

  for (const item of uniqueItems) {
    state.requestedDownloadKeys.add(item.key);
  }

  const result = await sendRuntimeMessage({
    type: "NUAA_REPLAY_DOWNLOAD",
    items: uniqueItems
  });

  if (result?.failed?.length) {
    for (const failed of result.failed) {
      state.requestedDownloadKeys.delete(failed.key);
      state.failures.push({
        title: failed.filename,
        url: failed.url,
        error: failed.error
      });
    }
  }

  setStatus(`${label}已加入队列 ${result?.queued?.length || 0} 个，跳过重复 ${result?.skipped?.length || 0} 个`);
  renderPanel();
  return result;
}

async function downloadCaptured() {
  const selectedItems = Array.from(state.selectedCaptureKeys)
    .map((key) => state.captures.get(key))
    .filter(Boolean)
    .sort(compareCaptureItems);
  const items = uniqueDownloadItems(selectedItems);

  if (items.length === 0) {
    if (!state.captures.size) {
      setStatus("还没有捕获到 MP4，请先播放一节课或点击扫描");
    } else if (!selectedItems.length) {
      setStatus("请先在列表中勾选要下载的视频");
    } else {
      setStatus("所选视频都已经加入过下载队列");
    }
    return;
  }

  await requestDownloads(items, "捕获列表下载");
}

function compareCaptureItems(a, b) {
  const numericA = Number(a.ordinal);
  const numericB = Number(b.ordinal);
  const orderA = Number.isFinite(numericA) ? numericA : 9999;
  const orderB = Number.isFinite(numericB) ? numericB : 9999;
  if (orderA !== orderB) {
    return orderA - orderB;
  }
  return (a.detectedAt || 0) - (b.detectedAt || 0);
}

async function clearSelectedCaptures() {
  const keys = Array.from(state.selectedCaptureKeys).filter((key) => state.captures.has(key));
  if (keys.length === 0) {
    setStatus("请先勾选要从列表中清空的视频");
    return;
  }

  for (const key of keys) {
    state.captures.delete(key);
    state.selectedCaptureKeys.delete(key);
    state.requestedDownloadKeys.delete(key);
    state.completedDownloadKeys.delete(key);
    state.currentDownloadStates.delete(key);
  }
  await sendRuntimeMessage({ type: "NUAA_REPLAY_FORGET_CAPTURES", keys });
  setStatus(`已从列表清空 ${keys.length} 个视频`);
  renderPanel();
}

function exportFailures() {
  const rows = state.failures.map((failure) => ({
    title: failure.title || "",
    url: failure.url || "",
    error: failure.error || ""
  }));
  const blob = new Blob([JSON.stringify(rows, null, 2)], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `nuaa-replay-failures-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

function setStatus(text) {
  state.status = text;
  renderPanel();
}

function toggleSelectAllCaptures() {
  const keys = Array.from(state.captures.keys());
  if (keys.length === 0) {
    setStatus("列表为空，请先扫描本页");
    return;
  }

  const allSelected = keys.every((key) => state.selectedCaptureKeys.has(key));
  if (allSelected) {
    for (const key of keys) {
      state.selectedCaptureKeys.delete(key);
    }
    setStatus("已取消选择全部视频");
  } else {
    for (const key of keys) {
      state.selectedCaptureKeys.add(key);
    }
    setStatus(`已选择 ${keys.length} 个视频`);
  }
  renderPanel();
}

function createPanel() {
  if (document.getElementById("nuaa-replay-downloader-panel")) {
    return;
  }

  const style = document.createElement("style");
  style.textContent = `
    #nuaa-replay-downloader-panel {
      position: fixed;
      right: 18px;
      bottom: 18px;
      width: 320px;
      z-index: 2147483647;
      background: #111827;
      color: #f9fafb;
      border: 1px solid rgba(255,255,255,.16);
      border-radius: 8px;
      box-shadow: 0 12px 36px rgba(0,0,0,.28);
      font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    #nuaa-replay-downloader-panel * { box-sizing: border-box; }
    .nrd-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 12px;
      border-bottom: 1px solid rgba(255,255,255,.12);
      font-weight: 650;
    }
    .nrd-body { padding: 12px; }
    .nrd-actions {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
      margin-bottom: 10px;
    }
    .nrd-btn {
      min-height: 32px;
      border: 0;
      border-radius: 6px;
      background: #2563eb;
      color: #fff;
      cursor: pointer;
      font: inherit;
      padding: 6px 8px;
    }
    .nrd-btn.secondary { background: #374151; }
    .nrd-btn.danger { background: #7f1d1d; }
    .nrd-btn:disabled {
      cursor: not-allowed;
      opacity: .55;
    }
    .nrd-status {
      color: #d1d5db;
      min-height: 20px;
      margin-bottom: 8px;
      word-break: break-word;
    }
    .nrd-counts {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 6px;
      margin-bottom: 10px;
    }
    .nrd-count {
      background: rgba(255,255,255,.08);
      border-radius: 6px;
      padding: 6px;
      text-align: center;
    }
    .nrd-count b { display: block; font-size: 16px; }
    .nrd-list {
      max-height: 170px;
      overflow: auto;
      border-top: 1px solid rgba(255,255,255,.1);
      padding-top: 8px;
    }
    .nrd-item {
      display: grid;
      grid-template-columns: 18px 1fr;
      gap: 8px;
      align-items: start;
      color: #e5e7eb;
      padding: 6px 0;
      border-bottom: 1px solid rgba(255,255,255,.08);
      word-break: break-word;
    }
    .nrd-check {
      width: 14px;
      height: 14px;
      margin-top: 2px;
      accent-color: #60a5fa;
    }
    .nrd-item small {
      display: block;
      color: #9ca3af;
      margin-top: 2px;
    }
    .nrd-close {
      border: 0;
      background: transparent;
      color: #f9fafb;
      cursor: pointer;
      font-size: 18px;
      line-height: 1;
    }
  `;
  document.documentElement.appendChild(style);

  const panel = document.createElement("div");
  panel.id = "nuaa-replay-downloader-panel";
  panel.innerHTML = `
    <div class="nrd-header">
      <span>课程回放下载</span>
      <button class="nrd-close" type="button" title="隐藏">×</button>
    </div>
    <div class="nrd-body">
      <div class="nrd-actions">
        <button class="nrd-btn" type="button" data-action="scan">扫描本页</button>
        <button class="nrd-btn" type="button" data-action="download">下载</button>
        <button class="nrd-btn secondary" type="button" data-action="selectAll">全选/取消</button>
        <button class="nrd-btn danger" type="button" data-action="clear">移除</button>
      </div>
      <div class="nrd-status"></div>
      <div class="nrd-counts">
        <div class="nrd-count"><b data-count="captures">0</b><span>捕获</span></div>
        <div class="nrd-count"><b data-count="downloads">0</b><span>下载</span></div>
        <div class="nrd-count"><b data-count="failures">0</b><span>失败</span></div>
      </div>
      <div class="nrd-list"></div>
    </div>
  `;
  document.documentElement.appendChild(panel);

  panel.addEventListener("click", (event) => {
    const action = event.target?.dataset?.action;
    if (action === "scan") scanStaticMp4Links();
    if (action === "download") downloadCaptured();
    if (action === "selectAll") toggleSelectAllCaptures();
    if (action === "clear") clearSelectedCaptures();
    if (event.target?.classList?.contains("nrd-close")) {
      panel.style.display = "none";
    }
  });

  panel.addEventListener("change", (event) => {
    if (!event.target?.classList?.contains("nrd-check")) {
      return;
    }

    const key = event.target.dataset.key;
    if (!key) {
      return;
    }
    if (event.target.checked) {
      state.selectedCaptureKeys.add(key);
    } else {
      state.selectedCaptureKeys.delete(key);
    }
    renderPanel();
  });

  renderPanel();
}

function renderPanel() {
  const panel = document.getElementById("nuaa-replay-downloader-panel");
  if (!panel) {
    return;
  }

  panel.querySelector(".nrd-status").textContent = state.status;
  panel.querySelector("[data-count='captures']").textContent = String(state.captures.size);
  panel.querySelector("[data-count='downloads']").textContent = String(state.requestedDownloadKeys.size);
  panel.querySelector("[data-count='failures']").textContent = String(state.failures.length);

  const list = panel.querySelector(".nrd-list");
  const items = Array.from(state.captures.values())
    .sort(compareCaptureItems)
    .slice(0, 12);
  list.innerHTML = items.length
    ? items.map((item) => `
      <div class="nrd-item">
        <input class="nrd-check" type="checkbox" data-key="${escapeHtml(item.key)}" ${state.selectedCaptureKeys.has(item.key) ? "checked" : ""}>
        <div>
          ${escapeHtml(`${item.ordinal ? `${String(item.ordinal).padStart(2, "0")} ` : ""}${item.title || "video"}`)}
          <small>${escapeHtml(state.requestedDownloadKeys.has(item.key) ? "已加入下载队列" : item.url)}</small>
        </div>
      </div>
    `).join("")
    : `<div class="nrd-item"><span></span><div>播放课程或点击扫描后，捕获到的 MP4 会显示在这里。</div></div>`;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

window.addEventListener("message", (event) => {
  if (event.source !== window || event.origin !== location.origin) {
    return;
  }

  if (event.data?.type === "NUAA_REPLAY_PAGE_CAPTURE") {
    const payload = {
      ...event.data.payload,
      courseTitle: event.data.payload?.courseTitle || getCourseTitle()
    };
    if (upsertCapture(payload)) {
      sendRuntimeMessage({ type: "NUAA_REPLAY_CAPTURE", payload });
      setStatus(`捕获到视频：${state.captures.get(resourceKeyFromUrl(payload.url))?.title || "video"}`);
    }
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "NUAA_REPLAY_CAPTURED") {
    upsertCapture(message.payload);
    setStatus(`捕获到视频：${state.captures.get(message.payload.key || resourceKeyFromUrl(message.payload.url))?.title || "video"}`);
  }

  if (message?.type === "NUAA_REPLAY_DOWNLOAD_CHANGED") {
    const key = message.payload.key || message.payload.downloadId || "queue";
    state.currentDownloadStates.set(key, message.payload);
    if (message.payload.key && ["queued", "starting", "in_progress"].includes(message.payload.state)) {
      state.requestedDownloadKeys.add(message.payload.key);
    }
    if (message.payload.key && message.payload.state === "complete") {
      state.completedDownloadKeys.add(message.payload.key);
    }
    if (message.payload.key && message.payload.state === "interrupted") {
      state.requestedDownloadKeys.delete(message.payload.key);
    }
    if (message.payload.error) {
      state.failures.push({
        title: message.payload.filename || message.payload.url,
        url: message.payload.url,
        error: message.payload.error
      });
    }
    renderPanel();
  }
});

injectHook();
scanStaticMp4Links({ showStatus: false });

if (isTopFrame) {
  createPanel();
  syncBackgroundCaptures().then(() => {
    setStatus(`就绪，当前捕获 ${state.captures.size} 个视频`);
  });
}
