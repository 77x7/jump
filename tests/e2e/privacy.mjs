#!/usr/bin/env node
/**
 * What leaves the browser because of Jump: nothing about the user's tabs,
 * bookmarks or history. Checked three ways: what the test sites receive, what
 * a page's service worker sees, and Chromium's own log of all network traffic.
 *
 * Usage (after `pnpm build`): xvfb-run -a node tests/e2e/privacy.mjs
 */
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { artifactDir, run, sleep, waitFor } from "./harness.mjs";

const netLog = path.join(artifactDir, `network-${process.pid}.json`);
process.on("exit", () => rmSync(netLog, { force: true }));

await run({ args: [`--log-net-log=${netLog}`, "--net-log-capture-mode=Everything"] }, async (browser, check) => {
  const { context, worker, command, palette, press, site, requests, port } = browser;
  for (const name of ["bank", "clinic", "mail"]) {
    const tab = await context.newPage();
    await tab.goto(site(name));
    await sleep(500);
  }
  const visited = await context.newPage();
  await visited.goto(site("visited-lawyer"));
  await sleep(500);
  await visited.close();
  await (await worker()).evaluate(async () => {
    for (const name of ["marked-union", "marked-rival"]) await chrome.bookmarks.create({ title: name, url: `https://${name}.test/` });
    await chrome.bookmarks.create({ title: "bank bookmark", url: (await chrome.tabs.query({})).find((tab) => tab.url.includes("bank")).url });
  });

  requests.length = 0;
  const page = await context.newPage();
  // localhost is a secure origin, so this page may have a service worker.
  await page.goto(`http://localhost:${port}/?t=stranger&sw=1`);
  await sleep(1000);
  await page.reload();
  await sleep(2000);
  const standby = await palette(page);
  check("the hidden palettes are loaded and show site icons", standby.hosts === 2 && standby.images.length >= 3, standby.images.map((src) => src.slice(0, 60)));

  await command("open-palette");
  await sleep(300);
  await page.keyboard.type("lawyer", { delay: 30 });
  const history = await waitFor(async () => (await palette(page)).rows.some((row) => row.includes("visited-lawyer")));
  check("a visited page is found", history, (await palette(page)).rows);
  await sleep(400);
  await press(page, "Escape", "Escape");
  await sleep(300);
  await command("open-bookmarks");
  await waitFor(async () => (await palette(page)).rows.length >= 3);
  await sleep(500);
  const bookmarks = await palette(page);
  check("bookmarks are listed", bookmarks.rows.length === 3, bookmarks.rows);
  check("a bookmark's icon comes from the local store", bookmarks.images.length > 0, bookmarks.images.length);
  await page.screenshot({ path: path.join(artifactDir, "privacy-bookmarks.png") });
  const remote = [...standby.images, ...bookmarks.images].filter((src) => !src.startsWith("data:"));
  check("every image in the page is plain data", remote.length === 0, remote);

  const leaked = requests.filter(({ host }) => host !== "localhost");
  check("no other site got a request while the page was open", leaked.length === 0, leaked);
  const seen = await page.evaluate(() => new Promise((resolve) => {
    navigator.serviceWorker.onmessage = (event) => resolve(event.data);
    navigator.serviceWorker.controller.postMessage("");
  }));
  check("the page's service worker is active", seen.length > 0, seen);
  const foreign = seen.filter((url) => new URL(url).hostname !== "localhost");
  check("the page's service worker saw only the page's own requests", foreign.length === 0, foreign);

  await context.close();
  const log = readFileSync(netLog, "utf8");
  const urls = [...new Set([...log.matchAll(/"url":"([^"]+)"/g)].map((match) => match[1]))];
  check("the browser's network log was recorded", urls.some((url) => url.includes("bank.test")), urls.length);
  const icons = urls.filter((url) => /s2\/favicons|gstatic\.com\/favicon/.test(url));
  check("no icon service was contacted", icons.length === 0, icons);
  const names = urls.filter((url) => /marked-|(google|gstatic).*(bank|clinic|lawyer)/.test(url));
  check("no bookmark or visited domain left the browser", names.length === 0, names);
});
