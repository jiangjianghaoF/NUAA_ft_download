(function installNuaaReplayHook() {
  if (window.__nuaaReplayDownloaderHookInstalled) {
    return;
  }
  window.__nuaaReplayDownloaderHookInstalled = true;

  const ABSOLUTE_MP4_PATTERN = /https?:\/\/[^\s"'<>\\]+?\.mp4(?:\?[^\s"'<>\\]*)?(?:#[^\s"'<>\\]*)?/ig;
  const RELATIVE_MP4_PATTERN = /(?:\/|\.\.?\/)[^\s"'<>\\]+?\.mp4(?:\?[^\s"'<>\\]*)?(?:#[^\s"'<>\\]*)?/ig;
  const seen = new Set();

  function postCapture(url, source, title) {
    if (!url || seen.has(url)) {
      return;
    }
    seen.add(url);

    window.postMessage({
      type: "NUAA_REPLAY_PAGE_CAPTURE",
      payload: {
        url,
        source,
        title: title || document.title || "",
        pageUrl: location.href,
        courseTitle: document.title || ""
      }
    }, location.origin);
  }

  function findUrlsInText(text, source) {
    if (typeof text !== "string" || text.indexOf(".mp4") === -1) {
      return;
    }

    const normalized = text.replace(/\\\//g, "/").replace(/&amp;/g, "&");
    const matches = [
      ...(normalized.match(ABSOLUTE_MP4_PATTERN) || []),
      ...(normalized.match(RELATIVE_MP4_PATTERN) || [])
    ];
    for (const raw of matches) {
      try {
        postCapture(new URL(raw, location.href).href, source);
      } catch {
        postCapture(raw, source);
      }
    }
  }

  function scanMediaElements() {
    for (const video of document.querySelectorAll("video")) {
      postCapture(video.currentSrc || video.src, "video-element", video.getAttribute("title") || video.title);
      for (const source of video.querySelectorAll("source")) {
        postCapture(source.src, "source-element", video.getAttribute("title") || video.title);
      }
    }

    for (const anchor of document.querySelectorAll("a[href*='.mp4']")) {
      postCapture(anchor.href, "anchor", anchor.textContent?.trim());
    }
  }

  function scanPerformanceEntries() {
    try {
      for (const entry of performance.getEntriesByType("resource")) {
        postCapture(entry.name, "performance");
      }
    } catch {
      // Ignore browsers that restrict resource timing entries.
    }
  }

  function runScan() {
    scanMediaElements();
    scanPerformanceEntries();
    findUrlsInText(document.documentElement?.innerHTML || "", "dom-html");
  }

  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    window.fetch = async function fetchWithMp4Capture(...args) {
      const response = await originalFetch.apply(this, args);
      try {
        const requestUrl = typeof args[0] === "string" ? args[0] : args[0]?.url;
        postCapture(new URL(requestUrl, location.href).href, "fetch-url");
      } catch {
        // Non-URL fetch inputs are ignored.
      }

      try {
        const contentType = response.headers.get("content-type") || "";
        if (/json|text|javascript|html/i.test(contentType)) {
          response.clone().text().then((text) => findUrlsInText(text, "fetch-response")).catch(() => {});
        }
      } catch {
        // Keep the page request untouched even when inspection fails.
      }

      return response;
    };
  }

  const OriginalXHR = window.XMLHttpRequest;
  if (typeof OriginalXHR === "function") {
    const originalOpen = OriginalXHR.prototype.open;
    OriginalXHR.prototype.open = function openWithMp4Capture(method, url, ...rest) {
      this.__nuaaReplayUrl = url;
      return originalOpen.call(this, method, url, ...rest);
    };

    const originalSend = OriginalXHR.prototype.send;
    OriginalXHR.prototype.send = function sendWithMp4Capture(...args) {
      this.addEventListener("load", () => {
        try {
          postCapture(new URL(this.__nuaaReplayUrl, location.href).href, "xhr-url");
        } catch {
          // Ignore malformed request URLs.
        }

        try {
          findUrlsInText(this.responseText, "xhr-response");
        } catch {
          // Binary responses and restricted responseText are expected sometimes.
        }
      });
      return originalSend.apply(this, args);
    };
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== location.origin) {
      return;
    }
    if (event.data?.type === "NUAA_REPLAY_SCAN") {
      runScan();
    }
  });

  const observer = new MutationObserver(() => scanMediaElements());
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src", "href"]
  });

  setInterval(scanPerformanceEntries, 2000);
  runScan();
})();
