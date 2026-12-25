#!/usr/bin/env node
/**
 * With Jump allowed in private windows: private and normal windows stay apart
 * and nothing done in a private window is saved.
 *
 * Usage (after `pnpm build`): xvfb-run -a node tests/e2e/private-window.mjs
 */
import { run, sleep, waitFor } from "./harness.mjs";

await run({}, async (browser, check) => {
  const { context, command, palette, press, allowIncognito, site, id } = browser;
  await allowIncognito();
  const workers = () => context.serviceWorkers().filter((entry) => entry.url().includes(id));
  const inPrivate = async (wanted) => {
    for (const entry of workers()) {
      if (await entry.evaluate(() => chrome.extension.inIncognitoContext).catch(() => undefined) === wanted) return entry;
    }
    return undefined;
  };
  const page = await context.newPage();
  await page.goto(site("normal"));
  await sleep(900);
  const normal = await inPrivate(false);
  await normal.evaluate((url) => chrome.windows.create({ incognito: true, url }), site("secret-clinic"));
  const hidden = await waitFor(() => inPrivate(true), 8000);
  check("the private window has its own copy of the extension", hidden);
  if (!hidden) return;
  await sleep(2000);
  const thumbnails = (entry) => entry.evaluate(async () => Object.values(await chrome.storage.session.get()).map((value) => value?.url ?? "").filter(Boolean));
  check("normal thumbnails are stored", (await thumbnails(normal)).some((url) => url.includes("normal")), await thumbnails(normal));
  check("no private thumbnail is stored", !(await thumbnails(normal)).some((url) => url.includes("secret-clinic")), await thumbnails(normal));
  check("the private side lists only private tabs", (await hidden.evaluate(async () => (await chrome.tabs.query({})).every((tab) => tab.incognito))));

  // Search and pin inside the private window, through the real page.
  const privatePage = await waitFor(() => context.pages().find((entry) => entry.url().includes("secret-clinic")), 3000);
  if (privatePage) {
    await hidden.evaluate(() => chrome.commands.onCommand.dispatch("open-palette"));
    await sleep(500);
    await press(privatePage, "Escape");
    await sleep(300);
    await hidden.evaluate(() => chrome.commands.onCommand.dispatch("open-tab-switcher"));
    await waitFor(async () => (await palette(privatePage)).images.some((src) => src.startsWith("data:image/webp")), 2000);
    check("the private switcher still shows its own thumbnail", (await palette(privatePage)).images.some((src) => src.startsWith("data:image/webp")));
    await press(privatePage, "Escape");
    await sleep(300);
    await hidden.evaluate(() => chrome.commands.onCommand.dispatch("open-palette"));
    await sleep(400);
    await privatePage.keyboard.type("secret", { delay: 30 });
    await sleep(500);
    check("the palette works in the private window", (await palette(privatePage)).rows.some((row) => row.includes("secret-clinic")), (await palette(privatePage)).rows);
    await hidden.evaluate(() => chrome.commands.onCommand.dispatch("pin-tab"));
    await sleep(300);
    await privatePage.keyboard.type(" illness", { delay: 30 });
    await sleep(400);
    await press(privatePage, "Enter");
    await sleep(900);
  }
  check("the private window could be driven", Boolean(privatePage));
  const searches = await hidden.evaluate(async () => (await chrome.tabs.query({})).map((tab) => tab.pendingUrl || tab.url));
  check("the private search did run", searches.some((url) => url.includes("illness")), searches);

  await page.bringToFront();
  await normal.evaluate(async () => {
    const tab = (await chrome.tabs.query({})).find((entry) => entry.url.includes("normal"));
    await chrome.windows.update(tab.windowId, { focused: true });
  });
  await sleep(500);
  await normal.evaluate(() => chrome.commands.onCommand.dispatch("open-tab-switcher"));
  await sleep(500);
  const switcher = await palette(page);
  check("the normal switcher shows no private tab", switcher.rows.length > 0 && !switcher.rows.some((row) => row.includes("secret")), switcher.rows);
  await press(page, "Escape");
  await sleep(300);

  const saved = await normal.evaluate(async () => JSON.stringify([await chrome.storage.local.get(), await chrome.storage.sync.get()]));
  check("no private search or pin was saved", !/secret|illness/.test(saved), saved);

  // The same actions in a normal window are saved: the check above can fail.
  await normal.evaluate(() => chrome.commands.onCommand.dispatch("open-palette"));
  await sleep(400);
  await page.keyboard.type("plain words", { delay: 20 });
  await sleep(300);
  await press(page, "Enter");
  await sleep(700);
  check("a normal search is saved", (await normal.evaluate(async () => JSON.stringify(await chrome.storage.local.get()))).includes("plain words"));
});
