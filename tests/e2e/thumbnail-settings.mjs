#!/usr/bin/env node
/**
 * Thumbnails can be turned off or refused for a site, which also deletes those
 * already stored. And tabs that were open while the extension updated.
 *
 * Usage (after `pnpm build`): xvfb-run -a node tests/e2e/thumbnail-settings.mjs
 */
import path from "node:path";
import { artifactDir, run, sleep, waitFor } from "./harness.mjs";

await run({}, async (browser, check) => {
  const { context, worker, command, palette, press, site, id } = browser;
  const stored = async () => (await worker()).evaluate(async () => Object.values(await chrome.storage.session.get()).flatMap((value) => value?.dataUrl ? [new URL(value.url).hostname] : []));
  const visit = async (name) => {
    const page = await context.newPage();
    await page.goto(site(name));
    await sleep(1300);
    return page;
  };
  await visit("bank");
  const page = await visit("news");
  check("both tabs have a thumbnail", (await stored()).includes("bank.test") && (await stored()).includes("news.test"), await stored());

  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${id}/popup.html`);
  await settings.setViewportSize({ width: 340, height: 1300 });
  await settings.fill('[aria-label="Site to never take thumbnails of"]', "https://www.bank.test/login");
  await settings.keyboard.press("Enter");
  check("blocking a site deletes its thumbnail only", await waitFor(async () => {
    const hosts = await stored();
    return !hosts.includes("bank.test") && hosts.includes("news.test");
  }), await stored());
  await settings.screenshot({ path: path.join(artifactDir, "settings.png") });
  const again = await visit("bank");
  check("a blocked site gets no new thumbnail", !(await stored()).includes("bank.test"), await stored());
  await again.close();
  await settings.bringToFront();
  await settings.getByLabel("Take thumbnails of tabs").uncheck();
  check("turning thumbnails off deletes all", await waitFor(async () => (await stored()).length === 0), await stored());
  await page.bringToFront();
  await sleep(1300);
  check("and takes no more", (await stored()).length === 0, await stored());

  // An update leaves the old copy behind in open tabs.
  await page.evaluate(() => { window.pageKeys = []; document.addEventListener("keydown", (event) => pageKeys.push(event.key)); });
  const reload = await context.newPage();
  await reload.goto("chrome://extensions/");
  await reload.evaluate(async (extensionId) => {
    await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
    await chrome.developerPrivate.reload(extensionId, { failQuietly: true });
  }, id);
  await sleep(1500);
  await reload.close();
  await page.bringToFront();
  await sleep(600);
  check("the old hidden palettes are still there after an update", (await palette(page)).hosts === 2, (await palette(page)).hosts);
  await command("open-palette");
  await waitFor(async () => (await palette(page)).open);
  await sleep(300);
  await page.keyboard.type("bank", { delay: 30 });
  await sleep(300);
  check("the palette works in a tab from before the update", (await palette(page)).selected?.includes("bank"), await palette(page));
  check("the page does not see the typing", !(await page.evaluate(() => pageKeys.join(""))).includes("bank"), await page.evaluate(() => pageKeys.join(" ")));
  await press(page, "Escape", "Escape");
  await sleep(900);
  check("the old palettes are gone", (await palette(page)).hosts === 2, (await palette(page)).hosts);
});
