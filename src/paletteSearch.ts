import { matchScore } from "./textMatch.ts";
import type { BookmarkItem, PaletteTab, PinnedTab } from "./types";
import type { BrowserHistoryItem } from "./browser";
import type { SearchHistoryEntry } from "./searchHistory";

export type SearchResult =
  | { kind: "tab"; tab: PaletteTab }
  | { kind: "pinned"; tab: PinnedTab }
  | { kind: "search"; query: string }
  | { kind: "url"; url: string }
  | { kind: "bang"; bang: string; label: string; query: string; url: string }
  | { kind: "history"; query: string; usedAt: number }
  | { kind: "bookmark"; bookmark: BookmarkItem }
  | { kind: "visited"; item: BrowserHistoryItem };

const BANGS: Record<string, { label: string; buildUrl: (query: string) => string }> = {
  g: { label: "Google", buildUrl: (query) => `https://www.google.com/search?q=${encodeURIComponent(query)}` },
  gh: { label: "GitHub", buildUrl: (query) => `https://github.com/search?q=${encodeURIComponent(query)}` },
  yt: { label: "YouTube", buildUrl: (query) => `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}` },
  b: { label: "Bing", buildUrl: (query) => `https://www.bing.com/search?q=${encodeURIComponent(query)}` },
  ddg: { label: "DuckDuckGo", buildUrl: (query) => `https://duckduckgo.com/?q=${encodeURIComponent(query)}` },
  so: { label: "Stack Overflow", buildUrl: (query) => `https://stackoverflow.com/search?q=${encodeURIComponent(query)}` },
  npm: { label: "npm", buildUrl: (query) => `https://www.npmjs.com/search?q=${encodeURIComponent(query)}` },
  mdn: { label: "MDN", buildUrl: (query) => `https://developer.mozilla.org/en-US/search?q=${encodeURIComponent(query)}` },
};

export function browserUrlFor(input: string) {
  const value = input.trim();
  if (!value) return undefined;

  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      return url.hostname ? url.toString() : undefined;
    } catch {
      return undefined;
    }
  }

  if (/^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:[/?#].*)?$/i.test(value)) return `http://${value}`;
  if (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d+)?(?:[/?#].*)?$/i.test(value)) {
    return `https://${value}`;
  }
  return undefined;
}

export function parseBang(input: string) {
  const match = input.trim().match(/^!(\S+)\s+(.+)$/);
  if (!match) return undefined;
  const [, bang, query] = match;
  const key = bang.toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(BANGS, key) || !query.trim()) return undefined;
  const provider = BANGS[key];
  return { bang: bang.toLowerCase(), label: provider.label, query: query.trim(), url: provider.buildUrl(query.trim()) };
}

type OpenResult = Extract<SearchResult, { kind: "tab" | "pinned" }>;

/**
 * Open tabs and closed pins matching the query, best match first. Pins come
 * first without a query and break ties with one, so a pin never hides a
 * better match. Equal matches keep the list's order (most recent first).
 */
function matchingTabs(tabs: PaletteTab[], closedPinnedTabs: PinnedTab[], query: string): OpenResult[] {
  const all: OpenResult[] = [
    ...closedPinnedTabs.map((tab) => ({ kind: "pinned" as const, tab })),
    ...tabs.map((tab) => ({ kind: "tab" as const, tab })),
  ];
  const isPinned = (result: OpenResult) => result.kind === "pinned" || result.tab.pinned;
  return all
    .map((result) => ({ result, score: query ? matchScore(result.tab, query) : 0 }))
    .filter(({ score }) => score >= 0)
    .sort((a, b) => b.score - a.score || Number(isPinned(b.result)) - Number(isPinned(a.result)))
    .map(({ result }) => result);
}

export function searchTabs(tabs: PaletteTab[], query: string) {
  return matchingTabs(tabs, [], query.trim()).flatMap((result) => result.kind === "tab" ? [result.tab] : []);
}

function searchActionFor(query: string): Exclude<SearchResult, { kind: "tab" | "pinned" | "history" | "bookmark" }> {
  const bang = parseBang(query);
  if (bang) return { kind: "bang", bang: bang.bang, label: bang.label, query: bang.query, url: bang.url };
  const url = browserUrlFor(query);
  if (url) return { kind: "url", url };
  return { kind: "search", query };
}

export function buildSearchResults(
  tabs: PaletteTab[],
  query: string,
  history: SearchHistoryEntry[] = [],
  browserHistory: BrowserHistoryItem[] = [],
  closedPinnedTabs: PinnedTab[] = [],
  bookmarks: BookmarkItem[] = [],
): SearchResult[] {
  const trimmed = query.trim();
  const openResults = matchingTabs(tabs, closedPinnedTabs, trimmed);
  if (!trimmed) return openResults;

  const action = searchActionFor(trimmed);
  const openUrls = new Set([
    ...tabs.map((tab) => tab.url),
    ...closedPinnedTabs.map((tab) => tab.url),
  ]);
  const bookmarkResults = bookmarks
    .filter((bookmark) => !openUrls.has(bookmark.url))
    .slice(0, 4)
    .map((bookmark) => ({ kind: "bookmark" as const, bookmark }));
  bookmarkResults.forEach(({ bookmark }) => openUrls.add(bookmark.url));
  const matchingHistory = history
    .filter((entry) => entry.query.toLowerCase().includes(trimmed.toLowerCase()))
    .map((entry) => ({ kind: "history" as const, query: entry.query, usedAt: entry.usedAt }));
  const visitedResults = browserHistory
    .filter((item) => !openUrls.has(item.url))
    .slice(0, 5)
    .map((item) => ({ kind: "visited" as const, item }));
  return [...openResults, action, ...bookmarkResults, ...[...visitedResults, ...matchingHistory].slice(0, 5)];
}
