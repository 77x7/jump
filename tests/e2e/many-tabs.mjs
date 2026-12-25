#!/usr/bin/env node
/**
 * Many tabs and bookmarks on a wide screen: cards stay inside the switcher,
 * lists render only what is near, and scrolling and selecting still reach the
 * end. Prints the main-thread time per typed letter.
 *
 * Usage (after `pnpm build`): xvfb-run -a -s "-screen 0 1920x1080x24" node tests/e2e/many-tabs.mjs
 */
import path from "node:path";
import { artifactDir, run, sleep, waitFor } from "./harness.mjs";

const TABS = Number(process.env.TABS ?? 100);
await run({ size: [1920, 1080] }, async (browser, check) => {
  const { context, worker, command, palette, press, site } = browser;
  const page = await context.newPage();
  await page.goto(site("work", "Work page"));
  await (await worker()).evaluate(async ([url, count]) => {
    for (let index = 0; index < count; index += 1) await chrome.tabs.create({ active: false, url: url.replace("NAME", `item ${index}`) });
    for (let index = 0; index < 300; index += 1) await chrome.bookmarks.create({ title: `mark ${index}`, url: `https://mark${index}.test/` });
  }, [site("item", "NAME"), TABS]);
  await sleep(3000);
  await page.bringToFront();
  await sleep(700);
  const session = await context.newCDPSession(page);
  await session.send("Performance.enable");
  const taskTime = async () => (await session.send("Performance.getMetrics")).metrics.find(({ name }) => name === "TaskDuration").value * 1000;

  // Boxes from inside the closed shadow root.
  const boxes = async (selector) => {
    await session.send("DOM.enable");
    const { root } = await session.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#jump-command-palette" });
    const { node } = await session.send("DOM.describeNode", { nodeId, depth: 1, pierce: true });
    const { object } = await session.send("DOM.resolveNode", { backendNodeId: node.shadowRoots[0].backendNodeId });
    const { result } = await session.send("Runtime.callFunctionOn", {
      objectId: object.objectId, returnByValue: true, arguments: [{ value: selector }],
      functionDeclaration: `function (selector) { return [...this.querySelectorAll(selector)].map((element) => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        return { left, right, top, bottom, id: element.id, active: element.getAttribute("aria-activedescendant"), selected: element.getAttribute("aria-selected") };
      }); }`,
    });
    return result.value;
  };

  await command("open-tab-switcher");
  await sleep(600);
  await page.screenshot({ path: path.join(artifactDir, "wide-switcher.png") });
  const [panel] = await boxes(".switcher-hud");
  const [track] = await boxes(".switcher-track");
  check("the cards' area stays inside the panel", track.left >= panel.left && track.right <= panel.right, { panel, track });
  check("the switcher names its selected card", track.active && (await boxes(`#${track.active}`))[0]?.selected === "true", track);
  await press(page, "Escape");
  await sleep(300);

  await command("open-palette");
  await sleep(300);
  const start = await taskTime();
  await page.keyboard.type("item", { delay: 60 });
  await sleep(700);
  console.log(`INFO  typing with ${TABS + 1} tabs: ${((await taskTime() - start) / 4).toFixed(0)} ms per letter`);
  const typed = await palette(page);
  check("only the rows near are rendered", typed.rows.length >= 8 && typed.rows.length < 30, typed.rows.length);
  const [input] = await boxes(".search-input");
  check("the search box names its selected row", input.active && (await boxes(`#${input.active}`))[0]?.selected === "true", input);
  // Up from the first row wraps to the last: the web search, after all tabs.
  await press(page, "ArrowUp");
  await sleep(200);
  check("Up from the first row reaches the last", (await palette(page)).selected !== typed.selected, (await palette(page)).selected);
  const [list] = await boxes(".item-list");
  const [last] = (await boxes("[role=option]")).filter(({ selected }) => selected === "true");
  check("the last row is in view", last.top >= list.top - 1 && last.bottom <= list.bottom + 1, { list, last });
  await press(page, "ArrowDown");
  for (let index = 0; index < 25; index += 1) await page.keyboard.press("ArrowDown");
  await sleep(300);
  const [row] = (await boxes("[role=option]")).filter(({ selected }) => selected === "true");
  check("25 rows down is selected and in view", row?.id === "jump-option-25" && row.bottom <= list.bottom + 1, row);
  await page.mouse.move((list.left + list.right) / 2, (list.top + list.bottom) / 2);
  await page.mouse.wheel(0, 2000);
  await sleep(400);
  const visible = (await boxes("[role=option]")).filter(({ top, bottom }) => bottom > list.top && top < list.bottom);
  check("scrolling with the wheel shows rows, not a gap", visible.length >= 7, visible.length);
  await page.screenshot({ path: path.join(artifactDir, "many-search.png") });
  await press(page, "Escape", "Escape");
  await sleep(300);

  await command("open-bookmarks");
  await waitFor(async () => (await palette(page)).rows.length > 0);
  const marks = await palette(page);
  check("only the bookmarks near are rendered", marks.rows.length < 40, marks.rows.length);
  await press(page, "Control+ArrowDown");
  await sleep(300);
  const [markList] = await boxes(".bookmark-list");
  const [mark] = (await boxes("[role=option]")).filter(({ selected }) => selected === "true");
  check("the last bookmark is selected and in view", mark?.id === "jump-bookmark-299" && mark.bottom <= markList.bottom + 1, { mark, markList });
  await page.screenshot({ path: path.join(artifactDir, "many-bookmarks.png") });
  await press(page, "Escape");
  await sleep(300);

  await (await worker()).evaluate(() => chrome.storage.sync.set({ viewMode: "gallery" }));
  await sleep(300);
  await command("open-palette");
  await sleep(300);
  await page.keyboard.type("item", { delay: 30 });
  await sleep(500);
  check("the thumbnail view starts with some cards", (await palette(page)).rows.length === 24, (await palette(page)).rows.length);
  await page.mouse.wheel(0, 6000);
  await sleep(400);
  check("and adds more while scrolling", (await palette(page)).rows.length > 24, (await palette(page)).rows.length);
  await page.screenshot({ path: path.join(artifactDir, "gallery.png") });
});
