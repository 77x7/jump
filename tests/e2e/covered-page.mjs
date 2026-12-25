#!/usr/bin/env node
/**
 * Pages that cover the palette or keep the keyboard: modal dialogs (also in a
 * shadow root), full-screen elements and frames. The palette must be usable or
 * at least always close with Escape. Also: tabs closed while it is open.
 *
 * Usage (after `pnpm build`): xvfb-run -a node tests/e2e/covered-page.mjs
 */
import path from "node:path";
import { artifactDir, run, sleep, waitFor } from "./harness.mjs";

await run({}, async (browser, check) => {
  const { context, command, palette, press, site, worker } = browser;
  const mail = await context.newPage();
  await mail.goto(site("mail", "Mail inbox"));
  const page = await context.newPage();
  await page.goto(site("work", "Work page"));
  await sleep(1500);
  const works = async (name) => {
    await command("open-palette");
    await sleep(350);
    await page.keyboard.type("mail", { delay: 25 });
    await sleep(250);
    const state = await palette(page);
    check(`${name}: typing finds a tab`, state.selected?.includes("Mail inbox"), { ...state, images: state.images.length });
    await page.screenshot({ path: path.join(artifactDir, `covered-${name.replace(/\W+/g, "-")}.png`) });
    await press(page, "Escape", "Escape");
    check(`${name}: Escape closes it`, await waitFor(async () => !(await palette(page)).open, 1500));
  };

  await works("plain page");
  await page.evaluate(() => document.getElementById("dialog").showModal());
  await works("modal dialog");
  await page.focus("#inner");
  await page.keyboard.type("still typing");
  check("modal dialog: its field still works afterwards", (await page.inputValue("#inner")) === "still typing", await page.inputValue("#inner"));
  // The page takes the dialog away while the palette is inside it.
  await command("open-palette");
  await sleep(300);
  await page.evaluate(() => document.getElementById("dialog").close());
  await sleep(100);
  await command("open-palette");
  await sleep(350);
  check("dialog closed by the page: the shortcut opens a new palette", (await palette(page)).open);
  await press(page, "Escape");
  check("dialog closed by the page: Escape closes it", await waitFor(async () => !(await palette(page)).open, 1500));
  await page.evaluate(() => window.openShadowDialog());
  await sleep(700);
  await works("dialog in a closed shadow root");
  await page.reload();
  await sleep(1500);
  // A popover covers the palette without keeping focus from it.
  const popover = (name) => page.evaluate((action) => {
    let box = document.getElementById("popover");
    if (!box) {
      box = Object.assign(document.createElement("div"), { id: "popover", popover: "manual", textContent: "Popover" });
      box.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;background:#333";
      document.body.append(box);
    }
    box[action]();
  }, name);
  const onTop = () => page.evaluate(() => {
    const host = document.getElementById("jump-command-palette");
    return { host: Boolean(host), topLayer: Boolean(host?.matches(":popover-open")) };
  });
  await popover("showPopover");
  await command("open-palette");
  await sleep(300);
  check("popover: the palette is above it", (await onTop()).topLayer, await onTop());
  await press(page, "Escape");
  await sleep(500);
  await works("popover");
  await popover("hidePopover");
  await sleep(500);
  await command("open-palette");
  await sleep(300);
  check("popover closed: the palette opens normally", (await onTop()).host && !(await onTop()).topLayer, await onTop());
  await press(page, "Escape");
  await sleep(500);
  // A dialog that opens over an open palette.
  await command("open-palette");
  await sleep(300);
  await page.evaluate(() => document.getElementById("dialog").showModal());
  await press(page, "Escape");
  check("dialog opened over the palette: Escape closes the palette", await waitFor(async () => !(await palette(page)).open, 1500));
  await page.evaluate(() => document.getElementById("dialog").close());
  for (const target of ["box", "frame"]) {
    await sleep(500);
    await page.evaluate((id) => document.getElementById(id).requestFullscreen(), target).catch(() => undefined);
    await sleep(800);
    check(`${target}: is full screen`, await page.evaluate(() => Boolean(document.fullscreenElement)));
    await works(`full screen ${target}`);
    await page.evaluate(() => document.fullscreenElement && document.exitFullscreen());
  }

  // Tabs closed elsewhere while the palette is open.
  // (A closed tab may still be offered as a visited page, "Open Tab".)
  const list = async () => (await palette(page)).rows.filter((row) => !row.includes("Open Tab")).join(" | ");
  for (const mode of ["open-palette", "open-tab-switcher"]) {
    const doomed = await context.newPage();
    await doomed.goto(site("doomed", "Doomed tab"));
    await sleep(600);
    await page.bringToFront();
    await sleep(600);
    await command(mode);
    await sleep(300);
    if (mode === "open-palette") await page.keyboard.type("test", { delay: 20 });
    await sleep(200);
    check(`${mode}: lists the tab`, (await list()).includes("Doomed tab"), await list());
    const before = (await palette(page)).selected;
    await doomed.close();
    check(`${mode}: a closed tab leaves the open list`, await waitFor(async () => !(await list()).includes("Doomed tab"), 2000), await list());
    check(`${mode}: still usable`, (await palette(page)).selected !== undefined, before);
    await press(page, "Escape", "Escape");
    check(`${mode}: Escape closes it`, await waitFor(async () => !(await palette(page)).open, 1500));
  }

  // A switch that fails, as when the tab closes at the same moment.
  const doomed = await context.newPage();
  await doomed.goto(site("doomed", "Doomed tab"));
  await sleep(600);
  await page.bringToFront();
  await sleep(600);
  await command("open-tab-switcher");
  await sleep(300);
  const failing = await (await worker()).evaluate(async () => {
    const original = chrome.tabs.update;
    Object.defineProperty(chrome.tabs, "update", {
      configurable: true, writable: true,
      value: () => {
        Object.defineProperty(chrome.tabs, "update", { configurable: true, writable: true, value: original });
        return Promise.reject(new Error("No tab with that id"));
      },
    });
    return chrome.tabs.update !== original;
  });
  check("(the next switch is made to fail)", failing);
  await press(page, "Enter");
  await sleep(300);
  check("a failed switch keeps the switcher open", (await palette(page)).open);
  await press(page, "Escape");
  check("a failed switch: Escape closes the switcher", await waitFor(async () => !(await palette(page)).open, 1500));
}, 70000);
