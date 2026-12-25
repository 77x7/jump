import type { UserSettings } from "./types";

/** A site as stored in the block list: a bare hostname without `www.`. */
export function normalizeSite(input: string) {
  const value = input.trim().toLowerCase();
  if (!value) return "";
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(value) ? value : `https://${value}`);
    return url.hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Whether a page may be photographed: thumbnails are on and its site is not blocked. */
export function thumbnailAllowed(
  settings: Pick<UserSettings, "showThumbnails" | "thumbnailBlocklist">,
  url: string,
) {
  if (!settings.showThumbnails) return false;
  if (settings.thumbnailBlocklist.length === 0) return true;
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return true;
  }
  return !settings.thumbnailBlocklist.some((site) => host === site || host.endsWith(`.${site}`));
}
