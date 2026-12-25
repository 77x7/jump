import { createRoot, type Root } from "react-dom/client";
import { App } from "./App";
import { EventRootContext } from "./eventRoot";
import { paletteGuardState } from "./paletteGuardState";
import type { BrowserMessage } from "./types";
import { paletteStyles } from "./paletteStyles";

type OpenMessage = Extract<BrowserMessage, { type: "open-palette" }>;
type PaletteMode = NonNullable<OpenMessage["mode"]>;

/**
 * One palette: a shadow host with a rendered App. Standby palettes are built
 * ahead of time while the page is idle, hidden and inert; an open only
 * reveals one. Each palette is used once: closing destroys it and a fresh
 * standby is built for the next open.
 */
type Palette = {
  mode: PaletteMode;
  host: HTMLDivElement;
  shadow: ShadowRoot;
  point: HTMLDivElement;
  root: Root;
  openHandlerRef: { current?: (message: OpenMessage) => void };
  activateRef: { current?: (message: OpenMessage) => void };
};

// Modes kept ready in standby. Bookmarks is rarer and builds on demand.
const STANDBY_MODES: PaletteMode[] = ["search", "switcher"];

// Shared with keyGuard.ts (document_start), which keeps the page from seeing
// or stealing palette keystrokes while these fields are set (only for the
// palette that is showing, never for a standby one).
const guardState = paletteGuardState();
const standby = new Map<PaletteMode, Palette>();
let active: Palette | undefined;

function render(palette: Palette, message?: OpenMessage) {
  palette.root.render(
    <EventRootContext.Provider value={palette.shadow}>
      <App
        onClose={() => closePalette(palette)}
        initialMode={palette.mode}
        initialActiveTabId={message?.activeTabId}
        initialTabs={message?.tabs}
        initialTabsVersion={message?.tabsVersion}
        initialSettings={message?.settings}
        startInStandby={!message}
        activateRef={palette.activateRef}
        openHandlerRef={palette.openHandlerRef}
      />
    </EventRootContext.Provider>,
  );
}

function createPalette(mode: PaletteMode, message?: OpenMessage): Palette {
  const host = document.createElement("div");
  // A standby palette is fully styled and laid out, but moved off-screen by a
  // transform on the host. Revealing changes only that transform: no restyle
  // and no layout of the palette (visibility or display would restyle every
  // element). Off-screen it cannot be clicked; tabindex=-1 keeps its shadow
  // tree out of Tab order and aria-hidden keeps it from screen readers.
  host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;transform:translateX(0);";
  if (!message) {
    host.style.transform = "translateX(-200vw)";
    host.tabIndex = -1;
    host.classList.add("jump-standby");
    host.setAttribute("aria-hidden", "true");
  }
  const shadow = host.attachShadow({ mode: "closed" });
  shadow.adoptedStyleSheets = [paletteStyles()];
  const point = document.createElement("div");
  shadow.append(point);
  // Without focus in the palette its keys arrive at `point` (see keyGuard.ts)
  // and no handler of the palette sees them: Escape must close it even then.
  shadow.addEventListener("keydown", (event) => {
    if (event.target === point && (event as KeyboardEvent).key === "Escape") closePalette(palette);
  });
  document.documentElement.append(host);
  const palette: Palette = { mode, host, shadow, point, root: createRoot(point), openHandlerRef: {}, activateRef: {} };
  if (message) {
    guardPalette(palette);
    revealPalette(palette);
  }
  render(palette, message);
  return palette;
}

// Route keystrokes to this palette (keyGuard.ts reads these fields), and make
// it focusable from the page again. tabindex must go before focus moves in:
// removing it from the host while focus is inside would blur the palette.
function guardPalette(palette: Palette) {
  active = palette;
  palette.host.removeAttribute("tabindex");
  guardState.host = palette.host;
  guardState.shadowRoot = palette.shadow;
  guardState.mountPoint = palette.point;
  guardState.lastFocus = undefined;
}

// Move the host on-screen. Called after the palette took focus: focus() has to
// bring style up to date first, which is free while nothing has changed yet,
// so the reveal costs one style update (in the next frame) instead of two.
function revealPalette(palette: Palette) {
  palette.host.id = "jump-command-palette";
  palette.host.style.transform = "translateX(0)";
  palette.host.classList.remove("jump-standby");
  palette.host.removeAttribute("aria-hidden");
}

const FOCUS_TARGET = ".search-input, .switcher-track";

function takesFocus(palette: Palette) {
  if (!palette.shadow.activeElement) {
    palette.shadow.querySelector<HTMLElement>(FOCUS_TARGET)?.focus({ preventScroll: true });
  }
  return palette.shadow.activeElement !== null;
}

/** Modal dialogs and full-screen elements, innermost last, also inside shadow roots. */
function modalElements(root: Document | ShadowRoot, found: Element[] = []) {
  for (const element of root.querySelectorAll("*")) {
    if (element.matches(":modal")) found.push(element);
    const inner = element instanceof HTMLElement ? chrome.dom?.openOrClosedShadowRoot?.(element) ?? element.shadowRoot : null;
    if (inner) modalElements(inner, found);
  }
  return found;
}

/** Whether something in the top layer covers the palette or keeps focus from it. */
function isCovered(palette: Palette) {
  // Searching a large page takes longer than the whole open, so do that only
  // when focus did not reach the palette, as under a modal dialog.
  return document.fullscreenElement !== null ||
    [...guardState.popovers ?? []].some((element) => element !== palette.host && element.matches(":popover-open")) ||
    (palette.shadow.activeElement === null && document.querySelector(":modal") !== null);
}

/**
 * Nothing in the page's normal layer can cover the palette, but a modal dialog,
 * a full-screen element or a popover (the browser's "top layer") does, and the
 * first two also make everything outside them unfocusable. Then the palette
 * joins the top layer, inside the blocking element.
 */
function ensureReachable(palette: Palette) {
  if (isCovered(palette)) {
    void bringToTopLayer(palette);
    return;
  }
  // A dialog inside a shadow root is not found by the query above. The
  // bookmark manager focuses itself just after rendering, so look then.
  setTimeout(() => {
    if (active === palette && !takesFocus(palette)) void bringToTopLayer(palette);
  }, 60);
}

async function bringToTopLayer(palette: Palette) {
  const { host } = palette;
  // Undo the browser's own popover box.
  host.style.cssText += "display:block;margin:0;border:0;padding:0;width:auto;height:auto;max-width:none;max-height:none;background:none;overflow:visible;";
  host.popover = "manual";
  const showIn = (parent: Element) => {
    try {
      if (host.parentElement !== parent) parent.append(host);
      if (!host.matches(":popover-open")) host.showPopover();
      return host.checkVisibility() && takesFocus(palette);
    } catch {
      return false;
    }
  };
  if (showIn(document.documentElement)) return;
  for (const element of modalElements(document).reverse()) if (showIn(element)) return;
  // A full-screen video or frame cannot contain the palette: leave full screen.
  if (document.fullscreenElement) {
    await document.exitFullscreen().catch(() => undefined);
    if (active !== palette || showIn(document.documentElement)) return;
  }
  // Never leave a palette that cannot be used or closed with the keyboard:
  // the toolbar popup is outside the page.
  if (active !== palette) return;
  closePalette(palette);
  void chrome.runtime.sendMessage({ type: "palette-blocked", mode: palette.mode } satisfies BrowserMessage).catch(() => undefined);
}

function closePalette(palette: Palette) {
  palette.root.unmount();
  palette.host.remove();
  if (active !== palette) return;
  active = undefined;
  guardState.host = undefined;
  guardState.shadowRoot = undefined;
  guardState.mountPoint = undefined;
  guardState.lastFocus = undefined;
  scheduleStandby();
}

function openPalette(message: OpenMessage) {
  // The page removed or hid the open palette (for example with the dialog it
  // was in): drop it and open a new one.
  if (active && !active.host.checkVisibility()) closePalette(active);
  if (active) {
    // Already showing: the palette handles cycling and mode changes itself.
    active.openHandlerRef.current?.(message);
    return;
  }
  const mode = message.mode ?? "search";
  const ready = standby.get(mode);
  if (ready) {
    standby.delete(mode);
    // No render unless the data sent with the open changed.
    guardPalette(ready);
    ready.activateRef.current?.(message);
    revealPalette(ready);
    ensureReachable(ready);
  } else {
    ensureReachable(createPalette(mode, message));
  }
  scheduleStandby();
}

let standbyScheduled = false;

function scheduleStandby() {
  if (standbyScheduled) return;
  standbyScheduled = true;
  const build = () => {
    standbyScheduled = false;
    for (const mode of STANDBY_MODES) {
      // Never build behind a showing palette's back: wait until it closes.
      if (active || standby.has(mode)) continue;
      standby.set(mode, createPalette(mode));
    }
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(build, { timeout: 2000 });
  else setTimeout(build, 200);
}

// Loaded at document_idle on every page (and injected on demand into tabs
// opened before the extension). A second injection must not add a second
// listener or a second set of standby palettes.
if (!guardState.paletteLoaded) {
  guardState.paletteLoaded = true;
  // A new copy starts with no state, so palettes already here were left behind by
  // the copy from before an update; nothing can open or close those any more.
  document.querySelectorAll(".jump-standby, #jump-command-palette").forEach((host) => host.remove());
  chrome.runtime.onMessage.addListener((message: BrowserMessage, _sender, sendResponse) => {
    if (message.type === "open-palette") openPalette(message);
    if (message.type === "request-close-selected-tab") sendResponse({ showing: active !== undefined });
  });
  scheduleStandby();
}
