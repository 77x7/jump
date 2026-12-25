import { useEffect, useState } from "react";
import { getFavicons } from "./browser";

/**
 * Site icons for the palette, as data: URLs from the background.
 *
 * An <img> pointing at a site's own icon must never be put in a page: the
 * request goes out from that page, so it tells the other site which page is
 * open and shows the page's service worker which tabs are. The background reads
 * Chrome's local icon store instead (see faviconFor in background.ts), which
 * uses no network, and pages only ever receive image data.
 */
type PageIcon = { url: string; version: string };

const BATCH_SIZE = 32;
const MAX_CACHED = 500;
const cache = new Map<string, string>();
const waiting = new Map<string, { page: PageIcon; callbacks: Set<(icon: string | undefined) => void> }>();
let flushScheduled = false;

const keyFor = (page: PageIcon) => `${page.version}\n${page.url}`;

function flush() {
  flushScheduled = false;
  const requests = [...waiting];
  waiting.clear();
  for (let start = 0; start < requests.length; start += BATCH_SIZE) {
    const batch = requests.slice(start, start + BATCH_SIZE);
    void getFavicons(batch.map(([, { page }]) => page)).catch(() => []).then((icons) => {
      batch.forEach(([key, { callbacks }], index) => {
        const icon = icons[index] ?? undefined;
        if (icon) {
          if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
          cache.set(key, icon);
        }
        callbacks.forEach((callback) => callback(icon));
      });
    });
  }
}

/** The icon of a page, or undefined while loading and when it has none. */
export function useFavicon(url: string, version = "") {
  const key = keyFor({ url, version });
  const [loaded, setLoaded] = useState<{ key: string; icon?: string }>();
  useEffect(() => {
    if (!url || cache.has(key)) return;
    const callback = (icon: string | undefined) => setLoaded({ key, icon });
    const entry = waiting.get(key) ?? { page: { url, version }, callbacks: new Set() };
    entry.callbacks.add(callback);
    waiting.set(key, entry);
    if (!flushScheduled) {
      flushScheduled = true;
      queueMicrotask(flush);
    }
    return () => void entry.callbacks.delete(callback);
  }, [key]);
  return cache.get(key) ?? (loaded?.key === key ? loaded.icon : undefined);
}
