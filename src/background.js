const MP4_PATTERN = /\.mp4(?:[?#]|$)/i;
const tabCaptures = new Map();
const downloadRecords = new Map();
const downloadQueues = new Map();
const activeDownloads = new Map();
const queuedKeys = new Map();

function normalizeUrl(url) {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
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

function safePart(value, fallback = "video") {
  return String(value || fallback)
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || fallback;
}

function makeFilename(item, index) {
  const course = safePart(item.courseTitle || documentTitleFromUrl(item.pageUrl), "NUAA课程回放");
  const title = safePart(item.title || `第${String(index + 1).padStart(2, "0")}节`, "video");
  const ordinal = String(item.ordinal || index + 1).padStart(2, "0");
  return `${course}/${ordinal}-${title}.mp4`;
}

function documentTitleFromUrl(pageUrl) {
  try {
    const url = new URL(pageUrl);
    return url.hostname || "NUAA课程回放";
  } catch {
    return "NUAA课程回放";
  }
}

function rememberCapture(tabId, payload) {
  if (!tabId || !payload?.url || !isMp4Url(payload.url)) {
    return;
  }

  const capture = {
    ...payload,
    url: normalizeUrl(payload.url),
    detectedAt: Date.now()
  };

  const key = resourceKeyFromUrl(capture.url);
  const captures = tabCaptures.get(tabId) || new Map();
  captures.set(key, { ...(captures.get(key) || {}), ...capture, key });
  tabCaptures.set(tabId, captures);

  chrome.tabs.sendMessage(tabId, {
    type: "NUAA_REPLAY_CAPTURED",
    payload: capture
  }).catch(() => {});
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId > 0 && isMp4Url(details.url)) {
      rememberCapture(details.tabId, {
        url: details.url,
        source: "webRequest",
        pageUrl: details.initiator || details.documentUrl || ""
      });
    }
  },
  {
    urls: [
      "http://ft.nuaa.edu.cn/*",
      "https://ft.nuaa.edu.cn/*"
    ],
    types: ["media", "xmlhttprequest", "other"]
  }
);

chrome.downloads.onChanged.addListener((delta) => {
  if (!downloadRecords.has(delta.id)) {
    return;
  }

  const record = downloadRecords.get(delta.id);
  if (delta.state?.current) {
    record.state = delta.state.current;
  }
  if (delta.error?.current) {
    record.error = delta.error.current;
  }
  downloadRecords.set(delta.id, record);

  chrome.tabs.sendMessage(record.tabId, {
    type: "NUAA_REPLAY_DOWNLOAD_CHANGED",
    payload: {
      downloadId: delta.id,
      key: record.key,
      url: record.url,
      filename: record.filename,
      state: record.state,
      error: record.error || ""
    }
  }).catch(() => {});

  if (record.state === "complete" || record.state === "interrupted") {
    if (record.state === "interrupted") {
      getQueuedKeys(record.tabId).delete(record.key);
    }
    activeDownloads.delete(record.tabId);
    processDownloadQueue(record.tabId);
  }
});

function getQueue(tabId) {
  if (!downloadQueues.has(tabId)) {
    downloadQueues.set(tabId, []);
  }
  return downloadQueues.get(tabId);
}

function getQueuedKeys(tabId) {
  if (!queuedKeys.has(tabId)) {
    queuedKeys.set(tabId, new Set());
  }
  return queuedKeys.get(tabId);
}

function notifyDownload(tabId, payload) {
  chrome.tabs.sendMessage(tabId, {
    type: "NUAA_REPLAY_DOWNLOAD_CHANGED",
    payload
  }).catch(() => {});
}

async function processDownloadQueue(tabId) {
  if (activeDownloads.has(tabId)) {
    return;
  }

  const queue = getQueue(tabId);
  const next = queue.shift();
  if (!next) {
    notifyDownload(tabId, {
      state: "idle",
      queued: 0
    });
    return;
  }

  activeDownloads.set(tabId, next.key);
  notifyDownload(tabId, {
    key: next.key,
    url: next.url,
    filename: next.filename,
    state: "starting",
    queued: queue.length
  });

  try {
    const downloadId = await chrome.downloads.download({
      url: next.url,
      filename: next.filename,
      conflictAction: "uniquify",
      saveAs: false
    });
    downloadRecords.set(downloadId, {
      tabId,
      key: next.key,
      url: next.url,
      filename: next.filename,
      state: "in_progress"
    });
    activeDownloads.set(tabId, downloadId);
    notifyDownload(tabId, {
      downloadId,
      key: next.key,
      url: next.url,
      filename: next.filename,
      state: "in_progress",
      queued: queue.length
    });
  } catch (error) {
    getQueuedKeys(tabId).delete(next.key);
    activeDownloads.delete(tabId);
    notifyDownload(tabId, {
      key: next.key,
      url: next.url,
      filename: next.filename,
      state: "interrupted",
      error: error?.message || String(error),
      queued: queue.length
    });
    processDownloadQueue(tabId);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const tabId = sender.tab?.id || message.tabId;

  if (message?.type === "NUAA_REPLAY_CAPTURE") {
    rememberCapture(tabId, message.payload);
    sendResponse({ ok: true });
    return true;
  }

  if (message?.type === "NUAA_REPLAY_GET_CAPTURES") {
    const captures = Array.from(tabCaptures.get(tabId)?.values() || []);
    sendResponse({ ok: true, captures });
    return true;
  }

  if (message?.type === "NUAA_REPLAY_CLEAR_CAPTURES") {
    tabCaptures.delete(tabId);
    downloadQueues.delete(tabId);
    queuedKeys.delete(tabId);
    sendResponse({ ok: true });
    return true;
  }

  if (message?.type === "NUAA_REPLAY_FORGET_CAPTURES") {
    const keys = new Set(Array.isArray(message.keys) ? message.keys : []);
    const captures = tabCaptures.get(tabId);
    if (captures && keys.size) {
      for (const key of keys) {
        captures.delete(key);
      }
    }
    sendResponse({ ok: true });
    return true;
  }

  if (message?.type === "NUAA_REPLAY_DOWNLOAD") {
    const items = Array.isArray(message.items) ? message.items.filter((item) => isMp4Url(item.url)) : [];
    const queued = [];
    const skipped = [];
    const failed = [];
    const keys = getQueuedKeys(tabId);
    const queue = getQueue(tabId);

    (async () => {
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        const filename = makeFilename(item, index);
        const key = item.key || resourceKeyFromUrl(item.url);

        if (keys.has(key)) {
          skipped.push({ key, url: item.url, reason: "already queued" });
          continue;
        }

        try {
          keys.add(key);
          queue.push({
            ...item,
            key,
            filename
          });
          queued.push({ key, url: item.url, filename });
        } catch (error) {
          failed.push({
            key,
            url: item.url,
            filename,
            error: error?.message || String(error)
          });
        }
      }

      processDownloadQueue(tabId);
      sendResponse({ ok: failed.length === 0, queued, skipped, failed });
    })();

    return true;
  }

  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabCaptures.delete(tabId);
  downloadQueues.delete(tabId);
  activeDownloads.delete(tabId);
  queuedKeys.delete(tabId);
});
