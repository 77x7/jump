import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { activateTab, closeTab, getBrowserHistory, getTabPreviews, getTabs, notifyPaletteClosed, notifyPaletteOpened, openUrl, searchBookmarks, searchWeb, setTabMuted, setTabPinned, type BrowserHistoryItem } from "./browser";
import { ChevronDownIcon, CornerDownLeftIcon, PinIcon, XIcon } from "./icons";
import { PaletteAction } from "./PaletteAction";
import { canStartPaletteDrag, dragPreviewCellForPoint, isAltModifierActive, nextFreeDragPosition, snapPalettePosition } from "./paletteDrag";
import { buildSearchResults, type SearchResult } from "./paletteSearch";
import { useListWindow, windowParts } from "./listWindow";
import { thumbnailAllowed } from "./thumbnails";
import { stalePreviewTabIds } from "./previewCache";
import { getSearchHistory, recordSearch, type SearchHistoryEntry } from "./searchHistory";
import { DEFAULT_SETTINGS, getStoredSettings, pinnedTabIdentity, saveStoredSettings, subscribeToSettings } from "./settings";
import { SWITCHER_ITEM_PITCH, SWITCHER_OVERSCAN, SWITCHER_TRACK_GAP, switcherWindow, switcherWindowKey } from "./switcherWindow";
import { useResolvedAppearance } from "./appearance";
import { useEventRoot } from "./eventRoot";
import { useMountEffect } from "./hooks/useMountEffect";
import { TabFavicon, TabSoundIndicator } from "./components/TabVisuals";
import { GalleryCard, SwitcherCard, middleClickProps } from "./components/TabCards";
import { BookmarkManager } from "./components/BookmarkManager";
import type { BookmarkItem, BrowserMessage, PalettePosition, PaletteTab, UserSettings } from "./types";

/** `.list-row` height plus the list's gap in styles.css. */
const LIST_ROW_PITCH = 46;
/** Gallery cards rendered at first, and added on each scroll near the end. */
const GALLERY_STEP = 24;

export function App({
  onClose,
  initialMode = "search",
  initialActiveTabId,
  initialTabs,
  initialTabsVersion,
  initialSettings,
  startInStandby = false,
  activateRef,
  openHandlerRef,
  messageHandlerRef,
}: {
  onClose: () => void;
  initialMode?: "search" | "switcher" | "bookmarks";
  initialActiveTabId?: number;
  /** Tab list and settings sent with the open, so the first render is complete. */
  initialTabs?: PaletteTab[];
  initialTabsVersion?: string;
  initialSettings?: UserSettings;
  /**
   * In-page palette only: rendered ahead of time, hidden and inert, so an open
   * only reveals it. The content script reveals it by calling activateRef,
   * which renders nothing unless the data sent with the open has changed.
   */
  startInStandby?: boolean;
  activateRef?: { current?: (message: Extract<BrowserMessage, { type: "open-palette" }>) => void };
  /** Set by the content script, which then routes open messages here. */
  openHandlerRef?: { current?: (message: Extract<BrowserMessage, { type: "open-palette" }>) => void };
  /** Set when messages arrive another way than chrome.runtime (the popup's port). */
  messageHandlerRef?: { current?: (message: BrowserMessage) => void };
}) {
  const [tabs, setTabs] = useState<PaletteTab[]>(initialTabs ?? []);
  const [history, setHistory] = useState<SearchHistoryEntry[]>([]);
  const [recentBrowserHistory, setRecentBrowserHistory] = useState<BrowserHistoryItem[]>([]);
  const [browserHistory, setBrowserHistory] = useState<BrowserHistoryItem[]>([]);
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"search" | "switcher" | "bookmarks">(initialMode);
  const [settings, setSettings] = useState<UserSettings>(initialSettings ?? DEFAULT_SETTINGS);
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({});
  const requestedPreviewIds = useRef(new Set<number>());
  const requestedPreviewUrls = useRef(new Map<number, string>());
  const previewRequestSequence = useRef(0);
  const previewRequestVersions = useRef(new Map<number, number>());
  // capturedAt of the preview shown for each tab, to tell when it is outdated.
  const previewStamps = useRef(new Map<number, number>());
  const [isDraggingPalette, setIsDraggingPalette] = useState(false);
  const [isPaletteDragReady, setIsPaletteDragReady] = useState(false);
  const paletteDragModifierRef = useRef(false);
  const [dragPosition, setDragPosition] = useState<PalettePosition | undefined>();
  const [dragPreviewCell, setDragPreviewCell] = useState<{ column: number; row: number }>();
  const paletteCardRef = useRef<HTMLDivElement>(null);
  const paletteDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startPosition: PalettePosition;
    moved: boolean;
  } | undefined>(undefined);
  const pointerDownAnchorRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    button: number;
  } | undefined>(undefined);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const appearance = useResolvedAppearance(settings);
  const eventRoot = useEventRoot();
  // Hovering selects a row only once the pointer has actually moved since the
  // palette opened: a palette that appears under a resting pointer (the toolbar
  // popup always does) must keep its first row selected.
  const pointerMovedRef = useRef(false);
  const lastPointerRef = useRef<{ x: number; y: number } | undefined>(undefined);
  useMountEffect(() => {
    // The first event only records where the pointer rests; a later one at a
    // different position is a real move.
    const handlePointerMove = (event: Event) => {
      if (!(event instanceof PointerEvent)) return;
      const last = lastPointerRef.current;
      if (last && (last.x !== event.screenX || last.y !== event.screenY)) pointerMovedRef.current = true;
      lastPointerRef.current = { x: event.screenX, y: event.screenY };
    };
    eventRoot.addEventListener("pointermove", handlePointerMove, { capture: true });
    return () => eventRoot.removeEventListener("pointermove", handlePointerMove, { capture: true });
  });
  const hoverSelect = (index: number) => {
    if (pointerMovedRef.current) setSelectedIndex(index);
  };

  const isSwitcher = mode === "switcher";
  const isBookmarks = mode === "bookmarks";
  const isGallery = settings.viewMode === "gallery";
  const [isExpanded, setIsExpanded] = useState(isSwitcher || initialSettings?.paletteViewMode === "expanded");
  const initialSwitcherIndex = isSwitcher && initialTabs && initialTabs.length > 0 && initialActiveTabId !== undefined
    ? (initialTabs.findIndex((tab) => tab.id === initialActiveTabId) + 1 + initialTabs.length) % initialTabs.length
    : undefined;
  const [selectedIndex, setSelectedIndex] = useState(initialSwitcherIndex ?? (isSwitcher ? 1 : 0));
  const initialSwitcherSelectionPending = useRef(isSwitcher && initialActiveTabId !== undefined && initialSwitcherIndex === undefined);
  const [isClosing, setIsClosing] = useState(false);
  const isClosingRef = useRef(false);
  // Set once the switcher has decided (switch, or close): keys still arriving
  // while it closes, such as the release of the Escape or Enter just pressed,
  // or of Alt, must not decide again.
  const switcherDoneRef = useRef(false);
  const ignoreReleaseRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const resultsRef = useRef<SearchResult[]>([]);
  const tabsRef = useRef(tabs);
  const modeRef = useRef(mode);
  const selectedIndexRef = useRef(selectedIndex);
  const refreshTabsRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const switchTabRef = useRef<(targetTab?: PaletteTab) => Promise<void>>(() => Promise.resolve());
  const muteTabRef = useRef<(targetTab?: PaletteTab) => Promise<void>>(() => Promise.resolve());
  const handleCloseRef = useRef<() => void>(() => undefined);
  tabsRef.current = tabs;
  modeRef.current = mode;
  const tabsRequestIdRef = useRef(0);
  const keepSelectedTabRef = useRef<number | undefined>(undefined);
  const tabsVersionRef = useRef(initialTabsVersion);
  // A ref, not state: revealing must not re-render the palette.
  const standbyRef = useRef(startInStandby);

  // Opened/closed bookkeeping (the background skips preview captures of a tab
  // showing the palette) covers only the time the palette is shown.
  useMountEffect(() => {
    if (!standbyRef.current) void notifyPaletteOpened().catch(() => undefined);
    return () => {
      if (!standbyRef.current) void notifyPaletteClosed().catch(() => undefined);
    };
  });

  // A standby palette in a page gets no tab events (content scripts have no
  // chrome.tabs), so refresh its list when the page comes back into view, once
  // right away and once after the background has seen the tab switch.
  useMountEffect(() => {
    if (!standbyRef.current) return;
    const timers: number[] = [];
    const handleVisible = () => {
      if (!standbyRef.current || document.visibilityState !== "visible") return;
      void refreshTabsRef.current();
      timers.push(window.setTimeout(() => void refreshTabsRef.current(), 150));
    };
    document.addEventListener("visibilitychange", handleVisible);
    window.addEventListener("focus", handleVisible);
    return () => {
      document.removeEventListener("visibilitychange", handleVisible);
      window.removeEventListener("focus", handleVisible);
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  });

  // Load and subscribe to persistent settings
  useMountEffect(() => {
    void getStoredSettings().then((loaded) => {
      // Settings sent with the open are normally current; skip the re-render then.
      if (initialSettings && JSON.stringify(loaded) === JSON.stringify(initialSettings)) return;
      setSettings(loaded);
      if (modeRef.current === "search") setIsExpanded(loaded.paletteViewMode === "expanded");
    });
    void getSearchHistory().then(setHistory).catch(() => setHistory([]));
    void getBrowserHistory("", 8).then(setRecentBrowserHistory).catch(() => setRecentBrowserHistory([]));
    return subscribeToSettings(setSettings);
  });

  const historySearchTimerRef = useRef<number | undefined>(undefined);
  const historyRequestIdRef = useRef(0);
  const requestTabPreviews = useCallback((tabIds: number[]) => {
    const currentTabUrls = new Map(tabsRef.current.map((tab) => [tab.id, tab.url]));
    const missingTabIds = tabIds.filter((tabId) => {
      const currentUrl = currentTabUrls.get(tabId);
      if (currentUrl === undefined) return false;
      if (!requestedPreviewIds.current.has(tabId)) return true;
      if (requestedPreviewUrls.current.get(tabId) === currentUrl) return false;
      requestedPreviewIds.current.delete(tabId);
      previewRequestVersions.current.delete(tabId);
      requestedPreviewUrls.current.delete(tabId);
      return true;
    });
    if (missingTabIds.length === 0) return;

    const requestVersion = previewRequestSequence.current + 1;
    previewRequestSequence.current = requestVersion;
    const requestedUrls = new Map(missingTabIds.map((tabId) => [tabId, currentTabUrls.get(tabId)]));
    missingTabIds.forEach((tabId) => {
      requestedPreviewIds.current.add(tabId);
      requestedPreviewUrls.current.set(tabId, requestedUrls.get(tabId) ?? "");
      previewRequestVersions.current.set(tabId, requestVersion);
    });

    void getTabPreviews(missingTabIds).then((previews) => {
      const validPreviews = Object.fromEntries(Object.entries(previews).filter(([tabId]) => {
        const numericTabId = Number(tabId);
        const currentTab = tabsRef.current.find((tab) => tab.id === numericTabId);
        return previewRequestVersions.current.get(numericTabId) === requestVersion &&
          currentTab?.url === requestedUrls.get(numericTabId);
      }));
      if (Object.keys(validPreviews).length > 0) {
        Object.entries(validPreviews).forEach(([tabId, preview]) => previewStamps.current.set(Number(tabId), preview.capturedAt));
        setPreviewUrls((current) => ({
          ...current,
          ...Object.fromEntries(Object.entries(validPreviews).map(([tabId, preview]) => [tabId, preview.dataUrl])),
        }));
      }
      missingTabIds.forEach((tabId) => {
        if (!(String(tabId) in previews) && previewRequestVersions.current.get(tabId) === requestVersion) {
          requestedPreviewIds.current.delete(tabId);
          requestedPreviewUrls.current.delete(tabId);
          previewRequestVersions.current.delete(tabId);
        }
      });
    }).catch(() => {
      missingTabIds.forEach((tabId) => {
        requestedPreviewIds.current.delete(tabId);
        requestedPreviewUrls.current.delete(tabId);
        previewRequestVersions.current.delete(tabId);
      });
    });
  }, []);

  const invalidateTabPreviews = useCallback((tabIds: number[]) => {
    if (tabIds.length === 0) return;
    tabIds.forEach((tabId) => {
      requestedPreviewIds.current.delete(tabId);
      requestedPreviewUrls.current.delete(tabId);
      previewRequestVersions.current.delete(tabId);
      previewStamps.current.delete(tabId);
    });
    setPreviewUrls((current) => {
      const next = { ...current };
      tabIds.forEach((tabId) => delete next[String(tabId)]);
      return next;
    });
  }, []);

  const handleQueryChange = useCallback((value: string) => {
    const requestId = historyRequestIdRef.current + 1;
    historyRequestIdRef.current = requestId;
    setQuery(value);
    setSelectedIndex(0);
    setGalleryLimit(GALLERY_STEP);
    setIsExpanded(Boolean(value.trim()));
    if (historySearchTimerRef.current !== undefined) window.clearTimeout(historySearchTimerRef.current);
    const trimmed = value.trim().toLowerCase();
    const localMatches = trimmed
      ? recentBrowserHistory.filter((item) => `${item.title} ${item.url}`.toLowerCase().includes(trimmed))
      : [];
    setBrowserHistory(localMatches);
    // Keep the bookmarks that still match until the new ones arrive.
    setBookmarks((current) => trimmed
      ? current.filter((bookmark) => `${bookmark.title} ${bookmark.url}`.toLowerCase().includes(trimmed))
      : []);
    if (!trimmed) return;
    historySearchTimerRef.current = window.setTimeout(() => {
      // One update for both, so the list renders once. What is already listed
      // stays when either is unavailable.
      void Promise.allSettled([searchBookmarks(trimmed), getBrowserHistory(trimmed, 8)]).then(([marks, visits]) => {
        if (historyRequestIdRef.current !== requestId) return;
        if (marks.status === "fulfilled") setBookmarks(marks.value);
        if (visits.status === "fulfilled") {
          const seen = new Set(localMatches.map((item) => item.id));
          setBrowserHistory([...localMatches, ...visits.value.filter((item) => !seen.has(item.id))]);
        }
      });
    }, 100);
  }, [recentBrowserHistory]);

  useMountEffect(() => () => {
    historyRequestIdRef.current += 1;
    if (historySearchTimerRef.current !== undefined) window.clearTimeout(historySearchTimerRef.current);
  });

  const handleClose = useCallback(() => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    setIsClosing(true);
    setTimeout(() => {
      onClose();
    }, 130);
  }, [onClose]);
  handleCloseRef.current = handleClose;

  const refreshTabs = useCallback(async () => {
    const requestId = tabsRequestIdRef.current + 1;
    tabsRequestIdRef.current = requestId;
    try {
      const { tabs: tabList, version } = await getTabs();
      if (requestId !== tabsRequestIdRef.current) return;
      // Usually identical to the list sent with the open: skip a re-render.
      if (version && version === tabsVersionRef.current) return;
      tabsVersionRef.current = version;
      // An open palette follows live changes: keep the same tab selected when
      // others come or go.
      if (!standbyRef.current && !initialSwitcherSelectionPending.current) {
        const index = selectedIndexRef.current;
        const result = resultsRef.current[index];
        keepSelectedTabRef.current = modeRef.current === "switcher"
          ? tabsRef.current[index]?.id
          : result?.kind === "tab" ? result.tab.id : undefined;
      }
      const staleTabIds = stalePreviewTabIds(tabsRef.current, tabList);
      invalidateTabPreviews(staleTabIds);
      tabsRef.current = tabList;
      setTabs(tabList);
      // A standby switcher pre-selects the tab after this one (the tab that is
      // active and focused when the page is in view), as an open would.
      if (standbyRef.current && modeRef.current === "switcher" && tabList.length > 0) {
        const selfIndex = tabList.findIndex((tab) => tab.active && tab.windowFocused);
        setSelectedIndex((selfIndex + 1 + tabList.length) % tabList.length);
      }
      if (isSwitcher && initialSwitcherSelectionPending.current && tabList.length > 0) {
        const activeIndex = initialActiveTabId === undefined
          ? -1
          : tabList.findIndex((tab) => tab.id === initialActiveTabId);
        setSelectedIndex((activeIndex + 1 + tabList.length) % tabList.length);
        initialSwitcherSelectionPending.current = false;
      }
    } catch {
      if (requestId === tabsRequestIdRef.current) setTabs([]);
    }
  }, [initialActiveTabId, invalidateTabPreviews, isSwitcher]);
  refreshTabsRef.current = refreshTabs;

  // Keep focus inside the palette. The switcher has no input, so focusing its
  // container keeps keystrokes out of the page (and off the page's own
  // "type anywhere" focus handlers) while keyboard navigation runs.
  const focusForMode = useCallback(() => {
    if (modeRef.current === "switcher") trackRef.current?.focus({ preventScroll: true });
    else if (modeRef.current === "search") inputRef.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    if (!standbyRef.current) focusForMode();
  }, [mode, focusForMode]);

  // Reveal a standby palette: bring it up to date with the data sent with the
  // open and focus it. It is normally current already, so nothing re-renders.
  const activate = (activation: Extract<BrowserMessage, { type: "open-palette" }>) => {
    if (!standbyRef.current) return;
    standbyRef.current = false;
    pointerMovedRef.current = false;
    lastPointerRef.current = undefined;
    void notifyPaletteOpened().catch(() => undefined);
    if (activation.settings && JSON.stringify(activation.settings) !== JSON.stringify(settingsRef.current)) {
      setSettings(activation.settings);
      if (modeRef.current === "search") setIsExpanded(activation.settings.paletteViewMode === "expanded");
    }
    let currentTabs = tabsRef.current;
    if (activation.tabs && !(activation.tabsVersion && activation.tabsVersion === tabsVersionRef.current)) {
      tabsVersionRef.current = activation.tabsVersion;
      invalidateTabPreviews(stalePreviewTabIds(currentTabs, activation.tabs));
      currentTabs = activation.tabs;
      tabsRef.current = currentTabs;
      setTabs(currentTabs);
    }
    if (modeRef.current === "switcher" && currentTabs.length > 0) {
      const activeIndex = activation.activeTabId === undefined
        ? -1
        : currentTabs.findIndex((tab) => tab.id === activation.activeTabId);
      const nextIndex = (activeIndex + 1 + currentTabs.length) % currentTabs.length;
      if (nextIndex !== selectedIndexRef.current) setSelectedIndex(nextIndex);
      // The background holds a newer capture of this tab than the one shown:
      // fetch it. The old image (if any) stays until it arrives, so the open
      // itself renders nothing.
      if (activation.activePreviewAt !== undefined && activation.activeTabId !== undefined &&
        previewStamps.current.get(activation.activeTabId) !== activation.activePreviewAt) {
        const tabId = activation.activeTabId;
        requestedPreviewIds.current.delete(tabId);
        requestedPreviewUrls.current.delete(tabId);
        previewRequestVersions.current.delete(tabId);
        requestTabPreviews([tabId]);
      }
    }
    focusForMode();
  };
  if (activateRef) activateRef.current = activate;

  useMountEffect(() => {
    void refreshTabsRef.current();
    let refreshTimer: number | undefined;
    const scheduleRefresh = () => {
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined;
        void refreshTabsRef.current();
      }, 50);
    };
    const events =
      chrome.tabs && chrome.windows
        ? [
            chrome.tabs.onCreated,
            chrome.tabs.onRemoved,
            chrome.tabs.onActivated,
            chrome.windows.onFocusChanged,
          ]
        : [];
    const handleTabUpdated = (tabId: number, changeInfo: { url?: string }) => {
      if (changeInfo.url !== undefined) invalidateTabPreviews([tabId]);
      scheduleRefresh();
    };
    events.forEach((event) => event.addListener(scheduleRefresh));
    chrome.tabs?.onUpdated.addListener(handleTabUpdated);
    return () => {
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      events.forEach((event) => event.removeListener(scheduleRefresh));
      chrome.tabs?.onUpdated.removeListener(handleTabUpdated);
    };
  });

  // Unified message listener for both in-page overlay and new tab page
  useMountEffect(() => {
    const handleOpenMessage = (message: Extract<BrowserMessage, { type: "open-palette" }>) => {
      if (isClosingRef.current || standbyRef.current) return;
      {
        if (message.mode === "bookmarks") {
          setMode("bookmarks");
          setIsExpanded(false);
        } else if (message.mode === "switcher") {
          setMode("switcher");
          setIsExpanded(true);
          setSelectedIndex((currentIndex) => {
            const currentTabs = tabsRef.current;
            if (currentTabs.length === 0) return 0;
            if (modeRef.current === "switcher") return (currentIndex + 1) % currentTabs.length;
            const activeIndex = message.activeTabId === undefined
              ? -1
              : currentTabs.findIndex((tab) => tab.id === message.activeTabId);
            return (activeIndex + 1 + currentTabs.length) % currentTabs.length;
          });
        } else {
          setMode("search");
          handleQueryChange("");
          setIsExpanded(settingsRef.current.paletteViewMode === "expanded");
          setTimeout(() => inputRef.current?.focus(), 50);
        }
      }
    };
    if (openHandlerRef) openHandlerRef.current = handleOpenMessage;

    const handleMessage = (message: BrowserMessage) => {
      if (isClosingRef.current || standbyRef.current) return;
      if (message.type === "open-palette") {
        // In a page the content script routes opens (see openHandlerRef).
        if (!openHandlerRef) handleOpenMessage(message);
      } else if (message.type === "tabs-changed") {
        void refreshTabsRef.current();
      } else if (message.type === "cycle-tab-switcher") {
        setSelectedIndex((curr) => {
          const currentTabs = tabsRef.current;
          if (currentTabs.length === 0) return 0;
          return message.direction === "prev"
            ? (curr - 1 + currentTabs.length) % currentTabs.length
            : (curr + 1) % currentTabs.length;
        });
      } else if (message.type === "request-pin-selected-tab") {
        const currentTabs = tabsRef.current;
        const currentIndex = selectedIndexRef.current;
        const selectedResult = modeRef.current === "switcher"
          ? (currentTabs[currentIndex] ? { kind: "tab" as const, tab: currentTabs[currentIndex] } : undefined)
          : resultsRef.current[currentIndex];
        if (selectedResult?.kind === "tab") {
          void setTabPinned(selectedResult.tab, !selectedResult.tab.pinned).then(() => void refreshTabsRef.current());
        } else if (selectedResult?.kind === "pinned") {
          void setTabPinned(selectedResult.tab, false);
        }
      } else if (message.type === "request-close-selected-tab") {
        const currentTabs = tabsRef.current;
        const currentIndex = selectedIndexRef.current;
        const result = resultsRef.current[currentIndex];
        const target = modeRef.current === "switcher"
          ? currentTabs[currentIndex]
          : modeRef.current === "search" && result?.kind === "tab" ? result.tab : undefined;
        if (target) closeTabRef.current(target);
      } else if (message.type === "request-mute-selected-tab") {
        const currentTabs = tabsRef.current;
        const currentIndex = selectedIndexRef.current;
        const result = resultsRef.current[currentIndex];
        const selectedResult = modeRef.current === "switcher"
          ? currentTabs[currentIndex]
          : result?.kind === "tab" ? result.tab : undefined;
        void muteTabRef.current(selectedResult);
      }
    };

    if (messageHandlerRef) messageHandlerRef.current = handleMessage;
    if (chrome.runtime?.onMessage) {
      chrome.runtime.onMessage.addListener(handleMessage);
      return () => chrome.runtime.onMessage.removeListener(handleMessage);
    }
  });

  // Switch to selected tab
  const switchTab = useCallback(
    async (targetTab?: PaletteTab) => {
      if (!targetTab || switcherDoneRef.current) return;
      switcherDoneRef.current = true;
      if (await activateTab(targetTab).catch(() => false)) {
        handleClose();
        return;
      }
      // The tab is gone (closed meanwhile): stay open and usable, with a fresh list.
      // The key that chose it is still down; its release must not choose again.
      ignoreReleaseRef.current = true;
      switcherDoneRef.current = false;
      tabsVersionRef.current = undefined;
      void refreshTabsRef.current();
    },
    [handleClose]
  );
  switchTabRef.current = switchTab;

  const muteTab = useCallback(async (targetTab?: PaletteTab) => {
    if (!targetTab || (!targetTab.audible && !targetTab.muted)) return;
    const result = await setTabMuted(targetTab);
    if (!result.ok) return;
    tabsRequestIdRef.current += 1;
    setTabs((currentTabs) => currentTabs.map((tab) => tab.id === targetTab.id
      ? { ...tab, muted: result.muted }
      : tab));
  }, []);
  muteTabRef.current = muteTab;

  // Middle click on a tab closes it. The list drops it at once; the refresh
  // after the close brings in whatever else changed.
  const closeTabRef = useRef<(target: PaletteTab) => void>(() => undefined);
  const closeTabFromPalette = useCallback((target: PaletteTab) => {
    const remaining = tabsRef.current.filter((tab) => tab.id !== target.id);
    tabsRef.current = remaining;
    tabsVersionRef.current = undefined;
    tabsRequestIdRef.current += 1;
    setTabs(remaining);
    void closeTab(target).catch(() => undefined).finally(() => void refreshTabsRef.current());
  }, []);
  closeTabRef.current = closeTabFromPalette;

  const executeResult = useCallback((result?: SearchResult) => {
    if (!result) return;
    if (result.kind === "tab") {
      void switchTab(result.tab);
      return;
    }

    const openerTabId = tabs.find((tab) => tab.active && tab.windowFocused)?.id;
    if (result.kind === "visited" || result.kind === "pinned" || result.kind === "bookmark") {
      const url = result.kind === "visited" ? result.item.url
        : result.kind === "bookmark" ? result.bookmark.url : result.tab.url;
      void openUrl(url, openerTabId);
      handleClose();
      return;
    }

    const input = result.kind === "history" ? result.query : query;
    const action = result.kind === "history" ? buildSearchResults([], result.query)[0] : result;
    if (!action || action.kind === "tab" || action.kind === "pinned" || action.kind === "history" || action.kind === "visited" || action.kind === "bookmark") return;

    void recordSearch(input).then(() => getSearchHistory().then(setHistory));
    if (action.kind === "url" || action.kind === "bang") void openUrl(action.url, openerTabId);
    else void searchWeb(action.query);
    handleClose();
  }, [handleClose, switchTab, query, tabs]);

  // Global keyup/keydown handler for releasing Alt key and cycling in switcher mode
  useMountEffect(() => {
    const handleWindowKeyUp = (event: Event) => {
      if (!(event instanceof KeyboardEvent)) return;
      if (event.key === "Alt" || !isAltModifierActive(event)) {
        paletteDragModifierRef.current = false;
        setIsPaletteDragReady(false);
      }
      if (modeRef.current !== "switcher" || switcherDoneRef.current || isClosingRef.current || ignoreReleaseRef.current) return;
      if (event.key === "Alt" || !event.altKey) {
        const currentTabs = tabsRef.current;
        const currentIndex = selectedIndexRef.current;
        if (currentTabs.length > 0 && currentIndex < currentTabs.length) {
          void switchTabRef.current(currentTabs[currentIndex]);
        } else {
          handleCloseRef.current();
        }
      }
    };

    const handleWindowKeyDown = (event: Event) => {
      if (!(event instanceof KeyboardEvent)) return;
      ignoreReleaseRef.current = false;
      if (isAltModifierActive(event)) {
        paletteDragModifierRef.current = true;
        setIsPaletteDragReady(!settingsRef.current.disableMouseCommandPalette);
      }
      if (event.altKey && (event.key.toLowerCase() === "m" || event.code === "KeyM")) {
        event.preventDefault();
        event.stopPropagation();
        const currentTabs = tabsRef.current;
        const selectedResult = resultsRef.current[selectedIndexRef.current];
        const targetTab = modeRef.current === "switcher"
          ? currentTabs[selectedIndexRef.current]
          : selectedResult?.kind === "tab" ? selectedResult.tab : undefined;
        void muteTabRef.current(targetTab);
        return;
      }

      if (modeRef.current !== "switcher") return;
      if (switcherDoneRef.current || isClosingRef.current) {
        // Closing: keep the keys inside the palette, but act on none of them.
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        switcherDoneRef.current = true;
        handleCloseRef.current();
        return;
      }

      if (event.key === "ArrowLeft" || (event.key === "Tab" && event.shiftKey)) {
        event.preventDefault();
        event.stopPropagation();
        setSelectedIndex((curr) => (tabsRef.current.length ? (curr - 1 + tabsRef.current.length) % tabsRef.current.length : 0));
      } else if (event.key === "ArrowRight" || event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        setSelectedIndex((curr) => (tabsRef.current.length ? (curr + 1) % tabsRef.current.length : 0));
      } else if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        const currentTab = tabsRef.current[selectedIndexRef.current];
        if (currentTab) {
          void switchTabRef.current(currentTab);
        }
      }
    };

    eventRoot.addEventListener("keyup", handleWindowKeyUp, { capture: true });
    eventRoot.addEventListener("keydown", handleWindowKeyDown, { capture: true });
    return () => {
      eventRoot.removeEventListener("keyup", handleWindowKeyUp, { capture: true });
      eventRoot.removeEventListener("keydown", handleWindowKeyDown, { capture: true });
    };
  });

  // Keep saved pins visible even when their browser tab is closed.
  const closedPinnedTabs = useMemo(() => {
    const openIdentities = new Set(tabs.map((tab) => pinnedTabIdentity(tab.url)));
    return settings.pinnedTabs.filter((tab) => !openIdentities.has(tab.identity));
  }, [settings.pinnedTabs, tabs]);
  const results = useMemo(
    () => buildSearchResults(tabs, query, history, browserHistory, closedPinnedTabs, bookmarks),
    [query, tabs, history, browserHistory, closedPinnedTabs, bookmarks],
  );
  // Keep the latest result set available to the external message listener without syncing state.
  resultsRef.current = results;
  useLayoutEffect(() => {
    const keptTabId = keepSelectedTabRef.current;
    keepSelectedTabRef.current = undefined;
    if (keptTabId === undefined) return;
    const index = isSwitcher
      ? tabs.findIndex((tab) => tab.id === keptTabId)
      : results.findIndex((result) => result.kind === "tab" && result.tab.id === keptTabId);
    if (index >= 0) setSelectedIndex(index);
  }, [isSwitcher, results, tabs]);
  useLayoutEffect(() => {
    const itemCount = isSwitcher ? tabs.length : results.length;
    setSelectedIndex((index) => Math.min(index, Math.max(0, itemCount - 1)));
  }, [isSwitcher, results.length, tabs.length]);
  const activeIndex = isSwitcher
    ? Math.min(selectedIndex, Math.max(0, tabs.length - 1))
    : Math.min(selectedIndex, Math.max(0, results.length - 1));
  selectedIndexRef.current = activeIndex;

  // Only the rows near the selection and in view are rendered. The gallery's
  // cards vary in height, so it grows downwards instead.
  const listWindow = useListWindow(results.length, activeIndex, LIST_ROW_PITCH, 380);
  const [galleryLimit, setGalleryLimit] = useState(GALLERY_STEP);
  const galleryCount = Math.min(results.length, Math.max(galleryLimit, activeIndex + GALLERY_STEP / 2));
  const optionId = (index: number) => `jump-option-${index}`;
  const previewFor = (tab: PaletteTab) => thumbnailAllowed(settings, tab.url) ? previewUrls[String(tab.id)] : undefined;

  // A switcher palette is preloaded in every page, so mounting a card for every
  // tab costs every page hundreds of nodes and megabytes of heap. Render only
  // the cards around the selection and the visible scroll area instead; spacers
  // keep the track's width and every card's position unchanged.
  const [switcherScroll, setSwitcherScroll] = useState({ left: 0, width: 0 });
  const [switcherPitch, setSwitcherPitch] = useState(SWITCHER_ITEM_PITCH);
  const [switcherGap, setSwitcherGap] = useState(SWITCHER_TRACK_GAP);
  const switcherRange = useMemo(
    () => isSwitcher
      ? switcherWindow({
        count: tabs.length,
        activeIndex,
        scrollLeft: switcherScroll.left,
        viewportWidth: switcherScroll.width,
        itemWidth: switcherPitch,
        overscan: SWITCHER_OVERSCAN,
      })
      : [],
    [activeIndex, isSwitcher, switcherPitch, switcherScroll, tabs.length],
  );
  const switcherRangeRef = useRef(switcherRange);
  switcherRangeRef.current = switcherRange;

  useLayoutEffect(() => {
    if (isSwitcher && tabs.length > 0) {
      const selectedCard = trackRef.current?.querySelector<HTMLElement>(
        `[data-switcher-index="${activeIndex}"]`,
      );
      selectedCard?.scrollIntoView({ behavior: "auto", block: "nearest", inline: "center" });
      const start = Math.max(0, activeIndex - 3);
      requestTabPreviews(tabs.slice(start, activeIndex + 5).map((tab) => tab.id));
      return;
    }

    const selectedItem = listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    const list = listRef.current;
    if (selectedItem && list) {
      const listRect = list.getBoundingClientRect();
      const itemRect = selectedItem.getBoundingClientRect();
      if (itemRect.top < listRect.top) {
        list.scrollTop -= listRect.top - itemRect.top;
      } else if (itemRect.bottom > listRect.bottom) {
        list.scrollTop += itemRect.bottom - listRect.bottom;
      }
    }

    if (isGallery) {
      const start = Math.max(0, activeIndex - 4);
      requestTabPreviews(results.slice(start, activeIndex + 8).flatMap((result) =>
        result.kind === "tab" ? [result.tab.id] : []
      ));
    }
  }, [activeIndex, isGallery, isSwitcher, requestTabPreviews, results, tabs]);

  // Keep the rendered window in step with the track: measure the card pitch
  // once (card width plus the track's gap), and on scroll widen it only when
  // the window actually changes, so scrolling costs no render per pixel.
  useLayoutEffect(() => {
    if (!isSwitcher) return;
    const track = trackRef.current;
    if (!track) return;

    const firstCard = track.querySelector<HTMLElement>("[data-switcher-index]");
    const gap = Number.parseFloat(getComputedStyle(track).columnGap) || SWITCHER_TRACK_GAP;
    const measuredCardWidth = firstCard?.offsetWidth ?? 0;
    const pitch = measuredCardWidth > 0 ? measuredCardWidth + gap : SWITCHER_ITEM_PITCH;
    if (Math.abs(pitch - switcherPitch) >= 0.5) setSwitcherPitch(pitch);
    if (Math.abs(gap - switcherGap) >= 0.5) setSwitcherGap(gap);

    // The visible width matters even before a scroll: it decides the window.
    const syncViewport = () => {
      const width = track.clientWidth;
      setSwitcherScroll((current) => (current.width === width && current.left === track.scrollLeft
        ? current
        : { left: track.scrollLeft, width }));
    };
    syncViewport();

    const handleScroll = () => {
      const next = switcherWindow({
        count: tabs.length,
        activeIndex,
        scrollLeft: track.scrollLeft,
        viewportWidth: track.clientWidth,
        itemWidth: pitch,
        overscan: SWITCHER_OVERSCAN,
      });
      if (switcherWindowKey(next) === switcherWindowKey(switcherRangeRef.current)) return;
      setSwitcherScroll({ left: track.scrollLeft, width: track.clientWidth });
    };
    track.addEventListener("scroll", handleScroll, { passive: true });
    window.addEventListener("resize", syncViewport);
    return () => {
      track.removeEventListener("scroll", handleScroll);
      window.removeEventListener("resize", syncViewport);
    };
  }, [activeIndex, isSwitcher, switcherGap, switcherPitch, tabs.length]);

  const autocompleteFocusedSuggestion = useCallback(() => {
    const result = results[activeIndex];
    const value = result?.kind === "pinned" || (result?.kind === "tab" && result.tab.pinned)
      ? result.tab.url
      : result?.kind === "bookmark"
        ? result.bookmark.url
      : result?.kind === "visited"
        ? result.item.url
        : result?.kind === "history"
          ? result.query
          : undefined;
    if (value === undefined) return false;
    handleQueryChange(value);
    inputRef.current?.focus();
    window.setTimeout(() => inputRef.current?.setSelectionRange(value.length, value.length), 0);
    return true;
  }, [activeIndex, handleQueryChange, results]);

  function handleSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      if (query) {
        handleQueryChange("");
        setIsExpanded(false);
      } else {
        handleClose();
      }
      return;
    }

    if (!isExpanded && (event.key === "ArrowDown" || event.key === "Tab")) {
      event.preventDefault();
      setIsExpanded(true);
      setSelectedIndex(0);
      return;
    }

    // Right completes only from the end of the text; elsewhere it moves the caret.
    const input = event.currentTarget;
    const caretAtEnd = input.selectionStart === query.length && input.selectionEnd === query.length;
    const plainRight = event.key === "ArrowRight" && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
    if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && query && !caretAtEnd) return;

    if ((isExpanded || Boolean(query.trim())) && plainRight && autocompleteFocusedSuggestion()) {
      event.preventDefault();
    } else if (isGallery && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      const direction = event.key === "ArrowRight" ? 1 : -1;
      setSelectedIndex((index) => Math.max(0, Math.min(index + direction, results.length - 1)));
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      setIsExpanded(true);
      const step = isGallery ? 2 : 1;
      setSelectedIndex((index) => isGallery
        ? Math.min(index + step, Math.max(0, results.length - 1))
        : results.length ? (index + step) % results.length : 0);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const step = isGallery ? 2 : 1;
      if (activeIndex < step && !query) {
        setIsExpanded(false);
      } else {
        setSelectedIndex((index) => isGallery
          ? Math.max(index - step, 0)
          : results.length ? (index - step + results.length) % results.length : 0);
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      executeResult(results[activeIndex]);
    }
  }

  const visiblePalettePosition = dragPosition ?? settings.palettePosition;

  // Minimal Search Mode (Command + Shift + P)
  // By default, initially only shows the search input bar.
  // Expands only when user types or presses Down arrow.
  const showDropdown = isExpanded || Boolean(query.trim());

  const startPaletteDrag = useCallback((clientX: number, clientY: number, pointerId: number, moved = false) => {
    const position = settingsRef.current.palettePosition;
    paletteDragRef.current = {
      pointerId,
      startX: clientX,
      startY: clientY,
      startPosition: position,
      moved,
    };
    setDragPosition(position);
    setDragPreviewCell(dragPreviewCellForPoint({
      clientX,
      clientY,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    }));
    setIsDraggingPalette(true);
  }, []);

  const updatePaletteDrag = useCallback((clientX: number, clientY: number, pointerId: number) => {
    const drag = paletteDragRef.current;
    if (!drag || drag.pointerId !== pointerId) return;
    if (Math.abs(clientX - drag.startX) > 3 || Math.abs(clientY - drag.startY) > 3) drag.moved = true;
    setDragPosition(nextFreeDragPosition({
      startX: drag.startX,
      startY: drag.startY,
      startPosition: drag.startPosition,
      clientX,
      clientY,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    }));
    setDragPreviewCell(dragPreviewCellForPoint({
      clientX,
      clientY,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    }));
  }, []);

  const releasePalettePointerCapture = useCallback((pointerId: number) => {
    try {
      const card = paletteCardRef.current;
      if (card?.hasPointerCapture?.(pointerId)) card.releasePointerCapture(pointerId);
    } catch {
      // Releasing capture is best-effort; window listeners already track the drag.
    }
  }, []);

  const finishPaletteDragAt = useCallback((clientX: number, clientY: number, pointerId: number) => {
    const drag = paletteDragRef.current;
    if (!drag || drag.pointerId !== pointerId) return;
    const card = paletteCardRef.current;
    const width = card?.getBoundingClientRect().width ?? 640;
    const height = card?.getBoundingClientRect().height ?? 54;
    const nextPosition = snapPalettePosition({
      ...dragPreviewCellForPoint({
        clientX,
        clientY,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      }),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      cardWidth: width,
      cardHeight: height,
    });
    paletteDragRef.current = undefined;
    pointerDownAnchorRef.current = undefined;
    releasePalettePointerCapture(pointerId);
    setIsDraggingPalette(false);
    setDragPosition(undefined);
    setDragPreviewCell(undefined);
    if (drag.moved) {
      setSettings((current) => ({ ...current, palettePosition: nextPosition }));
      void saveStoredSettings({ palettePosition: nextPosition }).then(setSettings);
    }
  }, [releasePalettePointerCapture]);

  const cancelPaletteDragAt = useCallback((pointerId: number) => {
    const drag = paletteDragRef.current;
    if (!drag || drag.pointerId !== pointerId) return;
    paletteDragRef.current = undefined;
    pointerDownAnchorRef.current = undefined;
    releasePalettePointerCapture(pointerId);
    setIsDraggingPalette(false);
    setDragPosition(undefined);
    setDragPreviewCell(undefined);
  }, [releasePalettePointerCapture]);

  // Track the drag at window level so moves keep arriving even when pointer
  // capture fails or events retarget outside the card (fast drags, native
  // input behaviors, shadow-DOM retargeting). Also starts the drag when Alt
  // is pressed mid-press, so both press orders work.
  useMountEffect(() => {
    const handleWindowPointerMove = (event: globalThis.PointerEvent) => {
      if (paletteDragRef.current) {
        updatePaletteDrag(event.clientX, event.clientY, event.pointerId);
        return;
      }
      const anchor = pointerDownAnchorRef.current;
      if (!anchor || anchor.pointerId !== event.pointerId) return;
      if (!(event.buttons & 1) || anchor.button !== 0) return;
      if (!isAltModifierActive(event) || settingsRef.current.disableMouseCommandPalette) return;
      if (Math.abs(event.clientX - anchor.startX) <= 3 && Math.abs(event.clientY - anchor.startY) <= 3) return;
      startPaletteDrag(event.clientX, event.clientY, event.pointerId, true);
    };
    const clearAnchorWithoutDrag = (pointerId: number) => {
      if (pointerDownAnchorRef.current?.pointerId === pointerId && !paletteDragRef.current) {
        pointerDownAnchorRef.current = undefined;
      }
    };
    const handleWindowPointerUp = (event: globalThis.PointerEvent) => {
      clearAnchorWithoutDrag(event.pointerId);
      finishPaletteDragAt(event.clientX, event.clientY, event.pointerId);
    };
    const handleWindowPointerCancel = (event: globalThis.PointerEvent) => {
      clearAnchorWithoutDrag(event.pointerId);
      cancelPaletteDragAt(event.pointerId);
    };
    const handleWindowBlur = () => {
      const drag = paletteDragRef.current;
      paletteDragModifierRef.current = false;
      setIsPaletteDragReady(false);
      if (drag) cancelPaletteDragAt(drag.pointerId);
    };
    window.addEventListener("pointermove", handleWindowPointerMove);
    window.addEventListener("pointerup", handleWindowPointerUp);
    window.addEventListener("pointercancel", handleWindowPointerCancel);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("pointermove", handleWindowPointerMove);
      window.removeEventListener("pointerup", handleWindowPointerUp);
      window.removeEventListener("pointercancel", handleWindowPointerCancel);
      window.removeEventListener("blur", handleWindowBlur);
    };
  });

  const handlePalettePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button === 0) {
      pointerDownAnchorRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        button: event.button,
      };
    }
    if (!canStartPaletteDrag({
      altKey: isAltModifierActive(event) || paletteDragModifierRef.current,
      button: event.button,
      mouseDisabled: settingsRef.current.disableMouseCommandPalette,
    })) return;
    event.preventDefault();
    startPaletteDrag(event.clientX, event.clientY, event.pointerId);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort; window-level listeners keep tracking the drag.
    }
  };

  const handlePalettePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (paletteDragRef.current) {
      updatePaletteDrag(event.clientX, event.clientY, event.pointerId);
      return;
    }
    const altActive = isAltModifierActive(event);
    if (paletteDragModifierRef.current !== altActive) {
      paletteDragModifierRef.current = altActive;
      setIsPaletteDragReady(altActive && !settingsRef.current.disableMouseCommandPalette);
    }
  };

  const finishPaletteDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    finishPaletteDragAt(event.clientX, event.clientY, event.pointerId);
  };

  const cancelPaletteDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    cancelPaletteDragAt(event.pointerId);
  };

  // Surfaces (panel, HUD, cards) read these custom properties so only their
  // backgrounds fade; text, icons, borders and highlights stay fully opaque.
  const surfaceStyle = {
    "--surface-alpha": settings.paletteOpacity,
    "--surface-blur": `${settings.paletteBlur}px`,
    ...appearance.cssVars,
  } as CSSProperties;

  if (isBookmarks) {
    return (
      <BookmarkManager
        theme={appearance.baseTheme}
        colorScheme={appearance.scheme}
        cssVars={appearance.cssVars}
        surfaceAlpha={settings.paletteOpacity}
        surfaceBlur={settings.paletteBlur}
        disableMouse={settings.disableMouseBookmarks}
        position={visiblePalettePosition}
        isClosing={isClosing}
        onClose={handleClose}
      />
    );
  }

  // Visual Horizontal Switcher Mode (Alt + Q)
  if (isSwitcher) {
    const spacerWidth = (cards: number) => `${cards * switcherPitch - switcherGap}px`;
    return (
      <div
        className={`palette-backdrop switcher-backdrop ${isClosing ? "is-closing" : ""}`}
        data-theme={appearance.baseTheme}
        data-scheme={appearance.scheme}
        style={surfaceStyle}
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) handleClose();
        }}
      >
        <div
          className={`switcher-hud ${isClosing ? "is-closing" : ""}`}
          role="dialog"
          aria-label="Tab Switcher"
        >
          <div
            className={`switcher-track ${tabs.length <= 3 ? "is-centered" : ""}`}
            ref={trackRef}
            role="listbox"
            tabIndex={-1}
            aria-label="Open tabs"
            aria-orientation="horizontal"
            aria-activedescendant={tabs.length > 0 ? optionId(activeIndex) : undefined}
          >
            {tabs.length === 0 ? (
              <div className="empty-state">
                <span>No open tabs</span>
              </div>
            ) : (
              <>
                {switcherRange.flatMap((range, rangeIndex) => {
                  const gapBefore = range.start - (rangeIndex === 0 ? 0 : switcherRange[rangeIndex - 1].end);
                  return [
                    ...(gapBefore > 0
                      ? [<div key={`spacer-${range.start}`} className="switcher-spacer" aria-hidden="true" style={{ width: spacerWidth(gapBefore) }} />]
                      : []),
                    ...tabs.slice(range.start, range.end).map((tab, offset) => {
                      const index = range.start + offset;
                      return (
                        <SwitcherCard
                          key={`switcher-${tab.windowId}-${tab.id}`}
                          tab={tab}
                          index={index}
                          isSelected={index === activeIndex}
                          id={optionId(index)}
                          setSize={tabs.length}
                          previewUrl={previewFor(tab)}
                          onClick={settings.disableMouseTabSwitcher ? undefined : () => void switchTab(tab)}
                          onMouseEnter={settings.disableMouseTabSwitcher ? undefined : () => hoverSelect(index)}
                          onToggleMute={settings.disableMouseTabSwitcher ? undefined : () => void muteTab(tab)}
                          onCloseTab={settings.disableMouseTabSwitcher ? undefined : () => closeTabFromPalette(tab)}
                        />
                      );
                    }),
                  ];
                })}
                {(switcherRange.at(-1)?.end ?? 0) < tabs.length && (
                  <div key="spacer-end" className="switcher-spacer" aria-hidden="true" style={{ width: spacerWidth(tabs.length - (switcherRange.at(-1)?.end ?? 0)) }} />
                )}
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`palette-backdrop ${isClosing ? "is-closing" : ""}`}
      data-theme={appearance.baseTheme}
      data-scheme={appearance.scheme}
      style={surfaceStyle}
      onMouseDown={(event) => {
        if (event.altKey) return;
        if (event.target === event.currentTarget) handleClose();
      }}
    >
      {isDraggingPalette && (
        <div className="palette-placement-grid" aria-hidden="true">
          {Array.from({ length: 9 }, (_, index) => (
            <div
              key={index}
              className={`palette-placement-cell ${dragPreviewCell?.column === index % 3 && dragPreviewCell?.row === Math.floor(index / 3) ? "is-preview" : ""}`}
            />
          ))}
        </div>
      )}
      <div
        ref={paletteCardRef}
        className={`palette-card ${showDropdown ? "is-expanded" : ""} ${isGallery && showDropdown ? "is-gallery-view" : ""} ${isClosing ? "is-closing" : ""} ${isPaletteDragReady ? "is-drag-ready" : ""} ${isDraggingPalette ? "is-dragging" : ""}`}
        style={{ left: `${visiblePalettePosition.x * 100}%`, top: `${visiblePalettePosition.y * 100}%` }}
        role="dialog"
        aria-modal="true"
        aria-label="Search tabs"
        onPointerDown={handlePalettePointerDown}
        onPointerMove={handlePalettePointerMove}
        onPointerUp={finishPaletteDrag}
        onPointerCancel={cancelPaletteDrag}
        onClickCapture={(event) => {
          // Alt+click is a drag gesture, never an activation: block buttons,
          // clear/expand toggles, and rows from firing while Alt is held.
          if (isAltModifierActive(event) || paletteDragModifierRef.current) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onPointerEnter={(event) => {
          const altActive = isAltModifierActive(event);
          paletteDragModifierRef.current = altActive;
          setIsPaletteDragReady(altActive && !settingsRef.current.disableMouseCommandPalette);
        }}
        onPointerLeave={() => {
          if (paletteDragRef.current) return;
          paletteDragModifierRef.current = false;
          setIsPaletteDragReady(false);
        }}
      >
        {/* Elevated 3D Search Bar Input Row */}
        <div className="search-bar-row">
          <input
            ref={inputRef}
            type="text"
            className="search-input"
            value={query}
            onChange={(event) => handleQueryChange(event.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder="Search tabs or the web"
            aria-label="Search open tabs or the web"
            role="combobox"
            aria-expanded={showDropdown}
            aria-controls="jump-results"
            aria-autocomplete="list"
            aria-activedescendant={showDropdown && results.length > 0 ? optionId(activeIndex) : undefined}
            autoComplete="off"
            spellCheck="false"
          />

          <div className="palette-actions">
            {query ? (
              <button
                type="button"
                className="clear-icon-btn"
                onClick={() => {
                  handleQueryChange("");
                  setSelectedIndex(0);
                  setIsExpanded(false);
                  inputRef.current?.focus();
                }}
                aria-label="Clear query"
              >
                <XIcon size={13} />
              </button>
            ) : null}
            <span className="palette-actions-label">{showDropdown ? "Hide" : "Show tabs"}</span>
            <button
              type="button"
              className={`actions-key ${showDropdown ? "active" : ""}`}
              onClick={() => {
                setIsExpanded((open) => !open);
                inputRef.current?.focus();
              }}
              aria-label={showDropdown ? "Hide results" : "Show results"}
              title={showDropdown ? "Hide results" : "Show results"}
            >
              <ChevronDownIcon size={13} />
            </button>
          </div>
        </div>

        {/* Dropdown Suggestions & Tabs */}
        {showDropdown && (
          <>
            <div className="palette-divider" />
            <div
              className={`item-list ${isGallery ? "gallery-grid" : ""}`}
              ref={listRef}
              role="listbox"
              id="jump-results"
              aria-label="Results"
              onScroll={(event) => {
                if (!isGallery) {
                  listWindow.onScroll(event);
                  return;
                }
                const list = event.currentTarget;
                if (list.scrollTop + list.clientHeight * 2 > list.scrollHeight) setGalleryLimit(galleryCount + GALLERY_STEP);
              }}
            >
              {results.length === 0 ? (
                <div className="empty-state">
                  <span>No matching tabs</span>
                </div>
              ) : isGallery ? (
                results.slice(0, galleryCount).map((result, index) => result.kind === "tab" ? (
                  <GalleryCard
                    key={`gal-${result.tab.windowId}-${result.tab.id}`}
                    tab={result.tab}
                    id={optionId(index)}
                    setSize={results.length}
                    index={index}
                    isSelected={index === activeIndex}
                    previewUrl={previewFor(result.tab)}
                    onClick={settings.disableMouseCommandPalette ? undefined : () => executeResult(result)}
                    onMouseEnter={settings.disableMouseCommandPalette ? undefined : () => hoverSelect(index)}
                    onToggleMute={settings.disableMouseCommandPalette ? undefined : () => void muteTab(result.tab)}
                    onCloseTab={settings.disableMouseCommandPalette ? undefined : () => closeTabFromPalette(result.tab)}
                  />
                ) : (
                  <PaletteAction
                    key={`${result.kind}-${index}`}
                    result={result}
                    id={optionId(index)}
                    setSize={results.length}
                    index={index}
                    isSelected={index === activeIndex}
                    onMouseEnter={settings.disableMouseCommandPalette ? undefined : () => hoverSelect(index)}
                    onClick={settings.disableMouseCommandPalette ? undefined : () => executeResult(result)}
                  />
                ))
              ) : (
                windowParts(listWindow.ranges, results.length).map((part) => {
                  if ("skip" in part) {
                    return <div key={`spacer-${part.at}`} className="list-spacer" aria-hidden="true" style={{ height: part.skip * LIST_ROW_PITCH - 2 }} />;
                  }
                  const { index } = part;
                  const result = results[index];
                  const isSelected = index === activeIndex;
                  if (result.kind !== "tab") {
                    return (
                      <PaletteAction
                        key={`${result.kind}-${index}`}
                        result={result}
                        id={optionId(index)}
                        setSize={results.length}
                        index={index}
                        isSelected={isSelected}
                        onMouseEnter={settings.disableMouseCommandPalette ? undefined : () => hoverSelect(index)}
                        onClick={settings.disableMouseCommandPalette ? undefined : () => executeResult(result)}
                      />
                    );
                  }
                  const tab = result.tab;
                  return (
                    <div
                      key={`tab-${tab.windowId}-${tab.id}`}
                      data-index={index}
                      style={{ "--item-index": index } as React.CSSProperties}
                      className={`list-row ${isSelected ? "selected" : ""}`}
                      role="option"
                      id={optionId(index)}
                      aria-selected={isSelected}
                      aria-setsize={results.length}
                      aria-posinset={index + 1}
                      onMouseEnter={settings.disableMouseCommandPalette ? undefined : () => hoverSelect(index)}
                      onClick={settings.disableMouseCommandPalette ? undefined : () => executeResult(result)}
                      {...middleClickProps(settings.disableMouseCommandPalette ? undefined : () => closeTabFromPalette(tab))}
                    >
                      <div className="list-row-left">
                        <span className="tab-favicon-wrapper">
                          <TabFavicon tab={tab} size={18} />
                        </span>
                        <div className="row-content">
                          <span className="row-title">{tab.title}</span>
                          {tab.pinned && <PinIcon className="tab-pinned-icon" size={12} />}
                          {tab.hostname && tab.hostname !== tab.title && (
                            <span className="row-domain">{tab.hostname}</span>
                          )}
                        </div>
                      </div>

                      <div className="list-row-trailing">
                        <TabSoundIndicator
                          tab={tab}
                          size={15}
                          onToggleMute={settings.disableMouseCommandPalette ? undefined : () => void muteTab(tab)}
                        />
                        <div className={`list-row-action ${isSelected ? "selected" : ""}`}>
                          <span className="action-text">{tab.active && tab.windowFocused ? "Current Tab" : "Switch to Tab"}</span>
                          {isSelected ? (
                            <span className="action-arrow-badge">
                              <CornerDownLeftIcon size={13} />
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
