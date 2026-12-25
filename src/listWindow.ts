import { useCallback, useState } from "react";
import { switcherWindow, switcherWindowKey, type SwitcherWindowRange } from "./switcherWindow";

const OVERSCAN = 6;

/**
 * The rows of a vertical list worth rendering: those around the selection and
 * those in view (the same windowing as the switcher's cards). `pitch` is the
 * row height plus the list's gap; rows all have the same height.
 */
export function useListWindow(count: number, activeIndex: number, pitch: number, viewport: number) {
  const [scroll, setScroll] = useState(0);
  const rangesAt = (top: number) => switcherWindow({
    count, activeIndex, scrollLeft: top, viewportWidth: viewport, itemWidth: pitch, overscan: OVERSCAN,
  });
  const ranges = rangesAt(scroll);
  const onScroll = useCallback((event: { currentTarget: EventTarget }) => {
    const top = (event.currentTarget as HTMLElement).scrollTop;
    setScroll((current) => switcherWindowKey(rangesAt(top)) === switcherWindowKey(rangesAt(current)) ? current : top);
  }, [count, activeIndex, pitch, viewport]);
  return { ranges, onScroll };
}

/** The rendered indexes, with the number of skipped rows before each range and at the end. */
export function windowParts(ranges: SwitcherWindowRange[], count: number) {
  const parts: ({ skip: number; at: number } | { index: number })[] = [];
  let next = 0;
  for (const { start, end } of ranges) {
    if (start > next) parts.push({ skip: start - next, at: next });
    for (let index = start; index < end; index += 1) parts.push({ index });
    next = end;
  }
  if (next < count) parts.push({ skip: count - next, at: next });
  return parts;
}
