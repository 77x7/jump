import { parsePreviewEntries, retainOpenTabPreviews, type PreviewEntry } from "./previewCache";
import { getStoredSettings, pinnedTabIdentity, saveStoredSettings } from "./settings";
import { thumbnailAllowed } from "./thumbnails";
import type { BookmarkItem, BrowserMessage, PaletteTab, TabList, TabPreview, UserSettings } from "./types";

const PREVIEW_CACHE_PREFIX = "tab-preview-v2:";
const PREVIEW_INDEX_KEY = "tab-preview-index-v1";
const PREVIEW_CAPTURE_INTERVAL_MS = 550;
const PREVIEW_MAX_WIDTH = 640;
const PREVIEW_MAX_HEIGHT = 400;
const HISTORY_CACHE_LIMIT = 100;

type HistoryResult = {
  id: string;
  url: string;
  title: string;
  lastVisitTime?: number;
};

const historyCache = new Map<string, HistoryResult[]>();
const historyRequests = new Map<string, Promise<HistoryResult[]>>();
function invalidateHistoryCache() {
  historyCache.clear();
}
let pinUpdateQueue = Promise.resolve();

function enqueuePinUpdate(update: () => Promise<void>) {
  const operation = pinUpdateQueue.catch(() => undefined).then(update);
  pinUpdateQueue = operation.catch(() => undefined);
  return operation;
}

// Previews live in session storage, one key per tab, plus a small index of
// which tab has which capture. A service worker that wakes up (Chrome stops it
// after 30 s idle, so most opens start one) loads only the index; images load
// for the tabs the palette asks for. Loading every image on wake took ~50 ms
// with 40 tabs and grew with each tab.
type PreviewStamp = { url: string; capturedAt: number };
const previewIndex = new Map<number, PreviewStamp>();
const previewImages = new Map<number, PreviewEntry>();
const overlayTabIds = new Set<number>();
let lastPreviewCaptureStartedAt = 0;

function hostnameFor(url?: string) {
  if (!url) return "";
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url.replace(/^[a-z]+:\/\//i, "").split("/")[0];
  }
}

function previewStorageKey(tabId: number) {
  return `${PREVIEW_CACHE_PREFIX}${tabId}`;
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = "";
  const chunkSize = 32_768;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

async function compactPreview(dataUrl: string) {
  try {
    const source = await createImageBitmap(await (await fetch(dataUrl)).blob());
    const scale = Math.min(1, PREVIEW_MAX_WIDTH / source.width, PREVIEW_MAX_HEIGHT / source.height);
    const width = Math.max(1, Math.round(source.width * scale));
    const height = Math.max(1, Math.round(source.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) {
      source.close();
      return null;
    }
    context.drawImage(source, 0, 0, width, height);
    source.close();
    const blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.82 });
    return `data:image/webp;base64,${bytesToBase64(new Uint8Array(await blob.arrayBuffer()))}`;
  } catch {
    return null;
  }
}

// Chrome shares session storage between normal and private windows, so a
// private window's previews stay in this worker's memory only.
const previewStore = chrome.extension.inIncognitoContext ? undefined : chrome.storage.session;

function previewIndexObject() {
  return Object.fromEntries([...previewIndex].map(([tabId, stamp]) => [String(tabId), stamp]));
}

async function persistPreview(entry: PreviewEntry) {
  try {
    await previewStore?.set({ [previewStorageKey(entry.tabId)]: entry, [PREVIEW_INDEX_KEY]: previewIndexObject() });
  } catch {
    // The in-memory cache remains usable if session storage is unavailable.
  }
}

function setPreview(entry: PreviewEntry) {
  previewImages.set(entry.tabId, entry);
  previewIndex.set(entry.tabId, { url: entry.url, capturedAt: entry.capturedAt });
}

// The stored preview of each tab, loading only images not yet in memory. An
// image whose capture no longer matches the index (replaced meanwhile) is
// never returned.
async function loadPreviews(tabIds: number[]) {
  await previewIndexReady;
  const current = (tabId: number) => {
    const stamp = previewIndex.get(tabId);
    const entry = previewImages.get(tabId);
    return stamp && entry?.capturedAt === stamp.capturedAt && entry.url === stamp.url ? entry : undefined;
  };
  const missing = tabIds.filter((tabId) => previewIndex.has(tabId) && !current(tabId));
  if (missing.length > 0) {
    const stored = await previewStore?.get(missing.map(previewStorageKey)).catch(() => ({})) ?? {};
    for (const entry of parsePreviewEntries(Object.values(stored))) {
      const stamp = previewIndex.get(entry.tabId);
      if (stamp?.capturedAt === entry.capturedAt && stamp.url === entry.url && !current(entry.tabId)) {
        previewImages.set(entry.tabId, entry);
      }
    }
  }
  return tabIds.flatMap((tabId) => current(tabId) ?? []);
}

// Session storage is cleared whenever the extension is reloaded or updated,
// so no older preview format can be present.
const previewIndexReady = (previewStore?.get(PREVIEW_INDEX_KEY) ?? Promise.resolve(undefined))
  .then((stored) => {
    const index: unknown = stored?.[PREVIEW_INDEX_KEY];
    if (typeof index !== "object" || index === null) return;
    for (const [tabId, stamp] of Object.entries(index)) {
      if (typeof stamp?.url === "string" && typeof stamp.capturedAt === "number" && !previewIndex.has(Number(tabId))) {
        previewIndex.set(Number(tabId), { url: stamp.url, capturedAt: stamp.capturedAt });
      }
    }
  })
  .catch(() => {});

async function removeCachedPreviews(tabIds: number[]) {
  await previewIndexReady;
  const present = tabIds.filter((tabId) => previewIndex.has(tabId) || previewImages.has(tabId));
  if (present.length === 0) return;
  present.forEach((tabId) => {
    previewIndex.delete(tabId);
    previewImages.delete(tabId);
  });
  await previewStore?.remove(present.map(previewStorageKey)).catch(() => undefined);
  await previewStore?.set({ [PREVIEW_INDEX_KEY]: previewIndexObject() }).catch(() => undefined);
}

async function capturePreview(tabId: number, windowId: number) {
  await previewIndexReady;

  try {
    const tab = await chrome.tabs.get(tabId);
    if (overlayTabIds.has(tabId) || !tab.active || tab.discarded || !tab.url) return null;
    if (!thumbnailAllowed(await cachedSettings(), tab.url)) return null;

    const capturedDataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
    const currentTab = await chrome.tabs.get(tabId);
    if (overlayTabIds.has(tabId) || !capturedDataUrl || currentTab.url !== tab.url || !currentTab.active) return null;

    const capturedAt = Date.now();
    const entry = {
      tabId,
      url: tab.url,
      dataUrl: capturedDataUrl,
      capturedAt,
    };
    setPreview(entry);

    // Make the raw preview available immediately. Compression and storage are
    // background work so they cannot delay the switcher or its repeat rate.
    void compactPreview(capturedDataUrl).then(async (dataUrl) => {
      if (dataUrl === null) return;
      const currentEntry = previewImages.get(tabId);
      if (currentEntry?.capturedAt !== capturedAt || currentEntry.url !== tab.url) return;
      const compactedEntry = { ...entry, dataUrl };
      setPreview(compactedEntry);
      await persistPreview(compactedEntry);
    }).catch(() => undefined);
    return entry;
  } catch {
    // Restricted browser pages and closed tabs cannot be captured.
    return null;
  }
}

// Previews are captured ahead of time, while a tab is on screen without the
// palette: shortly after it becomes active, finishes loading, or the palette
// closes over it. Opening the switcher then never waits for a capture (one
// takes ~20 ms), and a capture never shows the palette itself.
const PREVIEW_SETTLE_MS = 300;
const previewCaptureTimers = new Map<number, ReturnType<typeof setTimeout>>();

function schedulePreviewCapture(windowId: number, delay = PREVIEW_SETTLE_MS) {
  const pending = previewCaptureTimers.get(windowId);
  if (pending !== undefined) clearTimeout(pending);
  previewCaptureTimers.set(windowId, setTimeout(() => {
    previewCaptureTimers.delete(windowId);
    // Chrome allows two captures a second; wait out the interval, don't skip.
    const wait = lastPreviewCaptureStartedAt + PREVIEW_CAPTURE_INTERVAL_MS - Date.now();
    if (wait > 0) {
      schedulePreviewCapture(windowId, wait);
      return;
    }
    void chrome.tabs.query({ active: true, windowId }).then(([tab]) => {
      if (tab?.id === undefined || overlayTabIds.has(tab.id)) return;
      lastPreviewCaptureStartedAt = Date.now();
      return capturePreview(tab.id, windowId);
    }).catch(() => undefined);
  }, delay));
}

chrome.tabs.onActivated.addListener(({ windowId }) => schedulePreviewCapture(windowId));
chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" && tab.active) schedulePreviewCapture(tab.windowId);
});
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) schedulePreviewCapture(windowId);
});

// The palette script is declared in the manifest, so every page loads it and
// preloads the palette. Tabs opened before the extension was installed or
// reloaded have no working copy: it is injected there on the first open, with
// the keyboard guard, whose state it shares.
const PALETTE_SCRIPT = "assets/content.js";
const GUARD_SCRIPT = "assets/keyguard.js";

// One injection per tab at a time: a second open that arrives while the first
// injection is still running waits for it instead of evaluating the bundle twice.
const pendingInjections = new Map<number, Promise<boolean>>();

function injectPalette(tabId: number) {
  const pending = pendingInjections.get(tabId);
  if (pending) return pending;
  const injection = chrome.scripting.executeScript({ target: { tabId }, files: [GUARD_SCRIPT, PALETTE_SCRIPT] })
    .then(() => true, () => false) // Browser-owned pages (chrome://, the Web Store) cannot host the palette.
    .finally(() => pendingInjections.delete(tabId));
  pendingInjections.set(tabId, injection);
  return injection;
}

async function sendToTab(tab: chrome.tabs.Tab, message: BrowserMessage, { inject = false } = {}) {
  if (tab.id === undefined) return false;
  // A previous open's injection may still be running.
  await pendingInjections.get(tab.id);
  try {
    await chrome.tabs.sendMessage(tab.id, message);
    return true;
  } catch {
    // No palette in this tab yet ("Receiving end does not exist").
  }
  if (!inject || !(await injectPalette(tab.id))) return false;
  try {
    await chrome.tabs.sendMessage(tab.id, message);
    return true;
  } catch {
    return false;
  }
}

function searchHistory(query: string, maxResults: number) {
  const key = query.trim().toLowerCase();
  const cached = historyCache.get(key);
  if (cached) return Promise.resolve(cached.slice(0, maxResults));

  const allHistory = historyCache.get("");
  const activeRequest = historyRequests.get(key);
  if (activeRequest) return activeRequest.then((items) => items.slice(0, maxResults));

  const request = chrome.history.search({ text: key, maxResults: HISTORY_CACHE_LIMIT })
    .then((items) => items
      .filter((item): item is chrome.history.HistoryItem & { id: string; url: string } =>
        typeof item.id === "string" && typeof item.url === "string" && item.url !== ""
      )
      .map((item) => ({
        id: item.id,
        url: item.url,
        title: item.title?.trim() || item.url,
        lastVisitTime: item.lastVisitTime,
      }))
    );
  historyRequests.set(key, request);
  void request.then((items) => {
    historyCache.set(key, items);
    historyRequests.delete(key);
  }, () => historyRequests.delete(key));
  return request.then((items) => items.slice(0, maxResults));
}

async function sendToActiveTab(message: BrowserMessage, options?: { inject?: boolean }) {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab) await sendToTab(tab, message, options);
}

// Settings and the tab list are kept ready in memory and sent with every
// open, so the palette's first render already shows the user's theme and
// tabs instead of waiting for two round trips. Both are rebuilt when they
// change; a service worker that was asleep rebuilds them on first use.
let settingsCache: Promise<UserSettings> | undefined;
let tabsCache: Promise<TabList> | undefined;
// Versions are unique across service worker restarts, and a version always
// stands for one list content: comparing the list here, once per rebuild,
// spares every page from comparing it on open.
const tabsVersionPrefix = crypto.randomUUID();
let tabsVersionCount = 0;
let lastTabList: { json: string; version: string } | undefined;
let tabsRebuildTimer: ReturnType<typeof setTimeout> | undefined;

function cachedSettings() {
  settingsCache ??= getStoredSettings().catch((error: unknown) => {
    settingsCache = undefined;
    throw error;
  });
  return settingsCache;
}

function cachedTabs() {
  tabsCache ??= getTabs().then((tabs) => {
    const json = JSON.stringify(tabs);
    if (lastTabList?.json !== json) lastTabList = { json, version: `${tabsVersionPrefix}:${++tabsVersionCount}` };
    return { tabs, version: lastTabList.version };
  }).catch((error: unknown) => {
    tabsCache = undefined;
    throw error;
  });
  return tabsCache;
}

// A palette in a page cannot listen for tab events itself. Only the tab on
// screen in each window can show one; a page without an open palette ignores it.
async function notifyOpenPalettes() {
  const visible = await chrome.tabs.query({ active: true }).catch(() => []);
  for (const tab of visible) {
    if (tab.id === undefined || !canHostPalette(tab)) continue;
    void chrome.tabs.sendMessage(tab.id, { type: "tabs-changed" } satisfies BrowserMessage).catch(() => undefined);
  }
}

function invalidateTabs() {
  tabsCache = undefined;
  if (tabsRebuildTimer !== undefined) clearTimeout(tabsRebuildTimer);
  // Rebuild soon after a burst of tab events, so the next open finds it ready.
  tabsRebuildTimer = setTimeout(() => {
    tabsRebuildTimer = undefined;
    void cachedTabs().catch(() => undefined);
    void notifyOpenPalettes();
  }, 60);
}

[
  chrome.tabs.onCreated,
  chrome.tabs.onUpdated,
  chrome.tabs.onActivated,
  chrome.tabs.onMoved,
  chrome.tabs.onAttached,
  chrome.tabs.onDetached,
  chrome.tabs.onReplaced,
  chrome.tabs.onRemoved,
  chrome.windows.onFocusChanged,
  chrome.windows.onRemoved,
].forEach((event) => (event as { addListener(callback: () => void): void }).addListener(invalidateTabs));

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "sync" && areaName !== "local") return;
  settingsCache = undefined;
  invalidateTabs();
  if ("showThumbnails" in changes || "thumbnailBlocklist" in changes) void removeDisallowedPreviews();
});

/** Turning thumbnails off, or blocking a site, also deletes the ones already taken. */
async function removeDisallowedPreviews() {
  const [settings] = await Promise.all([cachedSettings(), previewIndexReady]);
  await removeCachedPreviews([...previewIndex].filter(([, { url }]) => !thumbnailAllowed(settings, url)).map(([tabId]) => tabId));
}

async function openPaletteData() {
  const [tabs, settings] = await Promise.all([
    cachedTabs().catch(() => undefined),
    cachedSettings().catch(() => undefined),
  ]);
  return { ...(tabs ? { tabs: tabs.tabs, tabsVersion: tabs.version } : {}), ...(settings ? { settings } : {}) };
}

async function getTabs(): Promise<PaletteTab[]> {
  const [tabs, windows, settings] = await Promise.all([
    chrome.tabs.query({}),
    chrome.windows.getAll({ populate: false }),
    cachedSettings(),
    previewIndexReady,
  ]);
  const browserTabs = tabs.filter(
    (tab): tab is chrome.tabs.Tab & { id: number; windowId: number } => tab.id !== undefined,
  );
  const pinnedTabs = settings.pinnedTabs.flatMap((pinnedTab) => {
    if (pinnedTab.identity) return [pinnedTab];
    const matchingTab = browserTabs.find((tab) => tab.id === pinnedTab.tabId);
    if (!matchingTab?.url) return [];
    return [{
      ...pinnedTab,
      identity: pinnedTabIdentity(matchingTab.url),
      url: matchingTab.url,
      title: matchingTab.title?.trim() || pinnedTab.title,
      hostname: hostnameFor(matchingTab.url),
    }];
  });
  if (JSON.stringify(pinnedTabs) !== JSON.stringify(settings.pinnedTabs)) {
    void enqueuePinUpdate(async () => {
      const latestSettings = await getStoredSettings();
      const migratedTabs = latestSettings.pinnedTabs.flatMap((pinnedTab) => {
        if (pinnedTab.identity) return [pinnedTab];
        const matchingTab = browserTabs.find((tab) => tab.id === pinnedTab.tabId);
        if (!matchingTab?.url) return [];
        return [{
          ...pinnedTab,
          identity: pinnedTabIdentity(matchingTab.url),
          url: matchingTab.url,
          title: matchingTab.title?.trim() || pinnedTab.title,
          hostname: hostnameFor(matchingTab.url),
        }];
      });
      await saveStoredSettings({ pinnedTabs: migratedTabs });
    });
  }
  const indexedPreviews = [...previewIndex].map(([tabId, stamp]) => ({ tabId, url: stamp.url }));
  const retainedTabIds = new Set(retainOpenTabPreviews(indexedPreviews, browserTabs).map((entry) => entry.tabId));
  const staleTabIds = indexedPreviews.map((entry) => entry.tabId).filter((tabId) => !retainedTabIds.has(tabId));
  if (staleTabIds.length > 0) void removeCachedPreviews(staleTabIds);

  const focusedWindows = new Set(windows.filter((window) => window.focused).map((window) => window.id));

  return browserTabs
    .map((tab) => {
      return {
        id: tab.id,
        windowId: tab.windowId,
        title: tab.title?.trim() || "Untitled tab",
        url: tab.url || "",
        hostname: hostnameFor(tab.url),
        index: tab.index,
        iconVersion: iconVersion(tab.favIconUrl),
        active: Boolean(tab.active),
        windowFocused: focusedWindows.has(tab.windowId),
        pinned: pinnedTabs.some((pinnedTab) => {
          if (pinnedTab.identity !== pinnedTabIdentity(tab.url || "")) return false;
          const liveIdMatch = browserTabs.some((candidate) => candidate.id === pinnedTab.tabId);
          return !liveIdMatch || pinnedTab.tabId === tab.id;
        }),
        audible: Boolean(tab.audible),
        muted: Boolean(tab.mutedInfo?.muted),
        lastAccessed: tab.lastAccessed,
      };
    })
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (settings.tabSwitchMode === "order") return a.index - b.index;
      if (a.windowFocused !== b.windowFocused) return a.windowFocused ? -1 : 1;
      if (a.active !== b.active) return a.active ? -1 : 1;
      return (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0);
    });
}

chrome.history.onVisited.addListener(invalidateHistoryCache);
chrome.history.onVisitRemoved.addListener(invalidateHistoryCache);

chrome.tabs.onRemoved.addListener((tabId) => {
  overlayTabIds.delete(tabId);
  void removeCachedPreviews([tabId]);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading" || changeInfo.url !== undefined) {
    overlayTabIds.delete(tabId);
    void removeCachedPreviews([tabId]);
  }
});

// Icons come from Chrome's own icon store (the "favicon" permission): local, so
// no site or icon service learns which pages the user has open, bookmarked or
// visited. They are sent as data: URLs because a page can watch the requests
// of images inside it, even with a chrome-extension: address.
const FAVICON_CACHE_LIMIT = 1000;
const faviconCache = new Map<string, string>();
let defaultFavicon: Promise<string | null> | undefined;

/** Short fingerprint of a tab's icon address, so a changed icon is fetched again. */
function iconVersion(favIconUrl?: string) {
  if (!favIconUrl) return undefined;
  let hash = favIconUrl.length;
  for (let index = 0; index < Math.min(favIconUrl.length, 2000); index += 1) hash = (hash * 31 + favIconUrl.charCodeAt(index)) | 0;
  return hash.toString(36);
}

async function readFavicon(pageUrl: string) {
  try {
    const response = await fetch(`${chrome.runtime.getURL("/_favicon/")}?pageUrl=${encodeURIComponent(pageUrl)}&size=32`);
    if (!response.ok) return null;
    return `data:image/png;base64,${bytesToBase64(new Uint8Array(await response.arrayBuffer()))}`;
  } catch {
    return null;
  }
}

async function faviconFor({ url, version }: { url: string; version: string }) {
  const key = `${version}\n${url}`;
  const cached = faviconCache.get(key);
  if (cached) return cached;
  // Chrome answers with a generic globe for unknown pages; the palette draws
  // its own, and asks again later in case the icon arrives.
  defaultFavicon ??= readFavicon("https://no-icon.invalid/");
  const [icon, generic] = await Promise.all([readFavicon(url), defaultFavicon]);
  if (!icon || icon === generic) return null;
  if (faviconCache.size >= FAVICON_CACHE_LIMIT) faviconCache.delete(faviconCache.keys().next().value!);
  faviconCache.set(key, icon);
  return icon;
}

function flattenBookmarks(nodes: chrome.bookmarks.BookmarkTreeNode[], folderPath: string[] = []): BookmarkItem[] {
  return nodes.flatMap((node) => {
    const nextPath = node.title ? [...folderPath, node.title] : folderPath;
    if (node.url) {
      return [{
        id: node.id,
        title: node.title.trim() || node.url,
        url: node.url,
        folderPath,
        dateAdded: node.dateAdded,
      }];
    }
    return node.children ? flattenBookmarks(node.children, nextPath) : [];
  });
}

async function getBookmarks(): Promise<BookmarkItem[]> {
  const tree = await chrome.bookmarks.getTree();
  return flattenBookmarks(tree).sort((a, b) => (b.dateAdded ?? 0) - (a.dateAdded ?? 0));
}

async function searchBookmarks(query: string): Promise<BookmarkItem[]> {
  const nodes = await chrome.bookmarks.search(query);
  return flattenBookmarks(nodes.filter((node) => node.url)).slice(0, 8);
}

type OpenMessage = Extract<BrowserMessage, { type: "open-palette" }>;

// Chrome does not let extensions draw on its own pages (New Tab, Settings,
// Extensions, the Web Store, ...). There the palette opens in the toolbar
// popup (palette.html) instead, so the shortcut works on every page.
let palettePopupPort: chrome.runtime.Port | undefined;
// The open message for a popup that is opening. Like the overlay, the popup
// renders from it, so its first frame already has the tab list and settings.
let pendingPopupMessage: OpenMessage | undefined;
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "palette-popup") return;
  palettePopupPort = port;
  if (pendingPopupMessage) port.postMessage(pendingPopupMessage);
  pendingPopupMessage = undefined;
  port.onDisconnect.addListener(() => {
    if (palettePopupPort === port) palettePopupPort = undefined;
  });
});

// Pages a content script can run on. Others go straight to the popup instead
// of waiting for a message and an injection that are bound to fail.
function canHostPalette(tab: chrome.tabs.Tab) {
  if (!tab.url) return false;
  // This extension's own pages (index.html) show the palette themselves.
  if (tab.url.startsWith(chrome.runtime.getURL(""))) return true;
  try {
    const url = new URL(tab.url);
    if (url.hostname === "chromewebstore.google.com" || (url.hostname === "chrome.google.com" && url.pathname.startsWith("/webstore"))) return false;
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "file:";
  } catch {
    return false;
  }
}

async function openInToolbarPopup(message: OpenMessage) {
  pendingPopupMessage = message;
  try {
    await chrome.action.setPopup({ popup: "palette.html" });
    await chrome.action.openPopup();
    return true;
  } catch {
    pendingPopupMessage = undefined;
    return false;
  } finally {
    // The toolbar button keeps opening the settings.
    await chrome.action.setPopup({ popup: "popup.html" }).catch(() => undefined);
  }
}

// Shows the palette in the active tab, or in the toolbar popup where the tab
// cannot host it. A palette already open in the popup takes the message.
async function openPaletteIn(tab: chrome.tabs.Tab, message: OpenMessage) {
  if (palettePopupPort) {
    palettePopupPort.postMessage(message);
    return;
  }
  if (canHostPalette(tab)) {
    if (tab.id !== undefined) overlayTabIds.add(tab.id);
    if (await sendToTab(tab, message, { inject: true })) return;
    if (tab.id !== undefined) overlayTabIds.delete(tab.id);
  }
  await openInToolbarPopup(message);
}

// Commands for the palette that is showing: the popup one if open, else the
// one in the active tab.
async function sendToPalette(message: BrowserMessage) {
  if (palettePopupPort) {
    palettePopupPort.postMessage(message);
    return;
  }
  await sendToActiveTab(message);
}

// The "Close tab" command (no default key; users bind it, for example to
// Ctrl+W, which pages cannot receive). With a palette showing it closes the
// tab selected there; otherwise it closes the current tab, as Ctrl+W would.
async function closeSelectedOrCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (palettePopupPort) {
    await sendToPalette({ type: "request-close-selected-tab" });
    return;
  }
  if (tab?.id === undefined) return;
  // Ask the page: this worker may have restarted since the palette opened and
  // forgotten about it, and closing the wrong tab loses the user's work.
  const answer: unknown = await chrome.tabs.sendMessage(tab.id, { type: "request-close-selected-tab" } satisfies BrowserMessage).catch(() => undefined);
  const showing = typeof answer === "object" && answer !== null && "showing" in answer && answer.showing === true;
  if (!showing) await chrome.tabs.remove(tab.id).catch(() => undefined);
}

async function openSearchPalette() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return;
  // Search mode does not need a fresh screenshot. Open it immediately and let
  // the switcher own screenshot capture, so the command never feels delayed.
  await openPaletteIn(tab, { type: "open-palette", mode: "search", ...(await openPaletteData()) });
}

let switcherOpenInFlight = false;

async function openTabSwitcher() {
  if (switcherOpenInFlight) return;
  switcherOpenInFlight = true;

  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab) return;

    // No capture here: previews are captured ahead of time (see
    // schedulePreviewCapture). Overlapping shortcut events are dropped instead
    // of queued for delivery after Alt is released. The message carries only
    // the active tab's preview stamp; the palette fetches the image when the
    // one it holds is older.
    await previewIndexReady;
    const activePreview = tab.id !== undefined ? previewIndex.get(tab.id) : undefined;
    await openPaletteIn(tab, {
      type: "open-palette",
      mode: "switcher",
      activeTabId: tab.id,
      ...(activePreview && activePreview.url === tab.url ? { activePreviewAt: activePreview.capturedAt } : {}),
      ...(await openPaletteData()),
    });
  } finally {
    switcherOpenInFlight = false;
  }
}

chrome.commands.onCommand.addListener((command) => {
  if (command === "open-palette") void openSearchPalette();
  if (command === "open-tab-switcher") void openTabSwitcher();
  if (command === "pin-tab") void sendToPalette({ type: "request-pin-selected-tab" });
  if (command === "close-tab") void closeSelectedOrCurrentTab();
  if (command === "open-bookmarks") {
    void chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(async ([tab]) => {
      if (tab) await openPaletteIn(tab, { type: "open-palette", mode: "bookmarks", ...(await openPaletteData()) });
    });
  }
});

// Show the shortcuts once after installing: Chrome silently leaves a shortcut
// unset when something else already uses its keys.
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install" && !chrome.extension.inIncognitoContext) void chrome.tabs.create({ url: "welcome.html" });
});

chrome.action.onClicked.addListener(() => void openSearchPalette());

chrome.runtime.onMessage.addListener((message: BrowserMessage, sender, sendResponse) => {
  if (message.type === "palette-opened") {
    if (sender.tab?.id !== undefined) overlayTabIds.add(sender.tab.id);
    return false;
  }

  if (message.type === "palette-closed") {
    if (sender.tab?.id !== undefined) overlayTabIds.delete(sender.tab.id);
    // Refresh the preview once the closing animation has finished.
    if (sender.tab?.active) schedulePreviewCapture(sender.tab.windowId, 400);
    return false;
  }

  if (message.type === "get-tabs") {
    void cachedTabs().then(sendResponse, () => sendResponse({ tabs: [], version: "" } satisfies TabList));
    return true;
  }

  if (message.type === "get-favicons") {
    void Promise.all(message.pages.slice(0, 32).map(faviconFor)).then(sendResponse);
    return true;
  }

  if (message.type === "search-bookmarks") {
    void searchBookmarks(message.query).then(sendResponse, () => sendResponse([]));
    return true;
  }

  if (message.type === "palette-blocked") {
    const tab = sender.tab;
    void openPaletteData().then((data) => openInToolbarPopup({
      type: "open-palette", mode: message.mode, activeTabId: tab?.id, ...data,
    }));
    return false;
  }

  if (message.type === "get-bookmarks") {
    void getBookmarks().then(sendResponse);
    return true;
  }

  if (message.type === "get-tab-previews") {
    const tabIds = message.tabIds
      .filter((tabId) => Number.isInteger(tabId) && tabId > 0)
      .slice(0, 12);
    void loadPreviews(tabIds).then((previews) => {
      sendResponse(Object.fromEntries(previews.map((preview) =>
        [String(preview.tabId), { dataUrl: preview.dataUrl, capturedAt: preview.capturedAt } satisfies TabPreview]
      )));
    }, () => sendResponse({}));
    return true;
  }

  if (message.type === "search-history") {
    void searchHistory(message.query, Math.min(message.maxResults ?? 8, 8)).then(sendResponse);
    return true;
  }

  if (message.type === "activate-tab") {
    void chrome.tabs.update(message.tab.id, { active: true })
      .then(() => chrome.windows.update(message.tab.windowId, { focused: true }))
      .then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }

  if (message.type === "close-tab") {
    void chrome.tabs.remove(message.tabId).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }

  if (message.type === "toggle-tab-muted") {
    void chrome.tabs.update(message.tabId, { muted: message.muted })
      .then(() => sendResponse({ ok: true, muted: message.muted }), () => sendResponse({ ok: false, muted: false }));
    return true;
  }

  if (message.type === "set-tab-pinned") {
    // Pins are saved and synced, so a private tab cannot be pinned.
    if (chrome.extension.inIncognitoContext) {
      sendResponse({ ok: false });
      return false;
    }
    const operation = enqueuePinUpdate(async () => {
      const settings = await getStoredSettings();
      const pinnedTabs = settings.pinnedTabs.filter((tab) => tab.identity !== message.tab.identity);
      if (message.pinned) pinnedTabs.push(message.tab);
      await saveStoredSettings({ pinnedTabs });
    });
    void operation.then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }

  if (message.type === "open-bookmark") {
    void chrome.tabs.create({ url: message.url }).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === "open-url") {
    void chrome.tabs.create({ url: message.url, openerTabId: message.openerTabId })
      .then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === "search-web") {
    void chrome.search.query({ text: message.query, disposition: "NEW_TAB" })
      .then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === "open-shortcut-settings") {
    void chrome.tabs.create({ url: "chrome://extensions/shortcuts" })
      .then(() => sendResponse({ ok: true }));
    return true;
  }

  return false;
});
