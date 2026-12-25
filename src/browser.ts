import { pinnedTabIdentity } from "./settings";
import type { BookmarkItem, BrowserMessage, PaletteTab, PinnedTab, TabList, TabPreview } from "./types";

export type BrowserHistoryItem = {
  id: string;
  url: string;
  title: string;
  lastVisitTime?: number;
};

export async function getTabs(): Promise<TabList> {
  return chrome.runtime.sendMessage({ type: "get-tabs" } satisfies BrowserMessage);
}

export async function getBookmarks(): Promise<BookmarkItem[]> {
  return chrome.runtime.sendMessage({ type: "get-bookmarks" } satisfies BrowserMessage);
}

export async function openBookmark(url: string) {
  await chrome.runtime.sendMessage({ type: "open-bookmark", url } satisfies BrowserMessage);
}

export function notifyPaletteOpened() {
  return chrome.runtime.sendMessage({ type: "palette-opened" } satisfies BrowserMessage);
}

export function notifyPaletteClosed() {
  return chrome.runtime.sendMessage({ type: "palette-closed" } satisfies BrowserMessage);
}

export async function getTabPreviews(tabIds: number[]) {
  const response: unknown = await chrome.runtime.sendMessage({
    type: "get-tab-previews",
    tabIds,
  } satisfies BrowserMessage);
  if (typeof response !== "object" || response === null) return {};
  return Object.fromEntries(Object.entries(response).filter(
    (entry): entry is [string, TabPreview] => {
      const preview: unknown = entry[1];
      return typeof preview === "object" && preview !== null &&
        typeof (preview as TabPreview).dataUrl === "string" &&
        typeof (preview as TabPreview).capturedAt === "number";
    },
  ));
}

export async function getBrowserHistory(query: string, maxResults = 8): Promise<BrowserHistoryItem[]> {
  return chrome.runtime.sendMessage({ type: "search-history", query, maxResults } satisfies BrowserMessage);
}

/** False when the tab could not be shown, for example because it was closed. */
export async function activateTab(tab: PaletteTab): Promise<boolean> {
  const response: unknown = await chrome.runtime.sendMessage({ type: "activate-tab", tab } satisfies BrowserMessage);
  return typeof response === "object" && response !== null && "ok" in response && response.ok === true;
}

export async function getFavicons(pages: { url: string; version: string }[]): Promise<(string | null)[]> {
  const response: unknown = await chrome.runtime.sendMessage({ type: "get-favicons", pages } satisfies BrowserMessage);
  return Array.isArray(response) ? response : [];
}

export async function searchBookmarks(query: string): Promise<BookmarkItem[]> {
  const response: unknown = await chrome.runtime.sendMessage({ type: "search-bookmarks", query } satisfies BrowserMessage);
  return Array.isArray(response) ? response : [];
}

type TabMuteResult = { ok: boolean; muted: boolean };

function isTabMuteResult(value: unknown): value is TabMuteResult {
  return typeof value === "object" && value !== null &&
    "ok" in value && typeof value.ok === "boolean" &&
    "muted" in value && typeof value.muted === "boolean";
}

export async function closeTab(tab: PaletteTab) {
  await chrome.runtime.sendMessage({ type: "close-tab", tabId: tab.id } satisfies BrowserMessage);
}

export async function setTabMuted(tab: PaletteTab) {
  const response: unknown = await chrome.runtime.sendMessage({
    type: "toggle-tab-muted",
    tabId: tab.id,
    muted: !tab.muted,
  } satisfies BrowserMessage);
  return isTabMuteResult(response) ? response : { ok: false, muted: tab.muted };
}

export async function setTabPinned(tab: PaletteTab | PinnedTab, pinned: boolean) {
  if ("id" in tab && !pinnedTabIdentity(tab.url)) return;
  const savedTab: PinnedTab = "id" in tab
    ? {
        tabId: tab.id,
        identity: pinnedTabIdentity(tab.url),
        url: tab.url,
        title: tab.title,
        hostname: tab.hostname,
      }
    : tab;
  await chrome.runtime.sendMessage({ type: "set-tab-pinned", tab: savedTab, pinned } satisfies BrowserMessage);
}

export async function openShortcutSettings() {
  await chrome.runtime.sendMessage({ type: "open-shortcut-settings" } satisfies BrowserMessage);
}

export async function openUrl(url: string, openerTabId?: number) {
  await chrome.runtime.sendMessage({ type: "open-url", url, openerTabId } satisfies BrowserMessage);
}

export async function searchWeb(query: string) {
  await chrome.runtime.sendMessage({ type: "search-web", query } satisfies BrowserMessage);
}

