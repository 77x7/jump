#!/usr/bin/env node
/**
 * Searching as a user types: typos, bookmarks, and the Right key.
 *
 * Usage (after `pnpm build`): xvfb-run -a node tests/e2e/search.mjs
 */
import path from "node:path";
import { artifactDir, run, sleep, waitFor } from "./harness.mjs";

await run({}, async (browser, check) => {
  const { context, worker, command, palette, press, site } = browser;
  await (await worker()).evaluate(() => chrome.bookmarks.create({ title: "Sourdough recipe", url: "https://bread.test/sourdough" }));
  await (await context.newPage()).goto(site("github", "Pull requests"));
  await (await context.newPage()).goto(site("mail", "Inbox (4)"));
  const page = await context.newPage();
  await page.goto(site("work", "Work page"));
  await sleep(1500);
  const search = async (text) => {
    await command("open-palette");
    await sleep(300);
    await page.keyboard.type(text, { delay: 30 });
    await sleep(450);
    return palette(page);
  };
  const close = async () => {
    await press(page, "Escape", "Escape");
    await sleep(300);
  };
  for (const [text, wanted] of [["githb", "Pull requests"], ["inbx", "Inbox"], ["pr", "Pull requests"]]) {
    check(`"${text}" finds ${wanted}`, (await search(text)).selected?.includes(wanted), (await palette(page)).rows);
    if (text === "githb") await page.screenshot({ path: path.join(artifactDir, "search-typo.png") });
    await close();
  }
  const { rows } = await search("sourdough");
  check("a bookmark is listed, after the web search", rows[0]?.includes("Search") && rows[1]?.includes("Sourdough recipe"), rows);
  await page.screenshot({ path: path.join(artifactDir, "search-bookmark.png") });
  await press(page, "ArrowDown", "Home", "ArrowRight");
  await page.keyboard.type("X");
  await sleep(200);
  check("Right inside the text only moves the caret", (await palette(page)).rows.some((row) => row.startsWith("sXourdough")), (await palette(page)).rows);
  await close();
  await search("sourdough");
  await press(page, "ArrowDown", "ArrowRight");
  await sleep(200);
  check("Right at the end still completes", (await palette(page)).rows.some((row) => row.includes("https://bread.test/sourdough")), (await palette(page)).rows);
  await close();
  await search("sourdough");
  await press(page, "ArrowDown", "Enter");
  check("Enter opens the bookmark", await waitFor(async () => (await (await worker()).evaluate(async () => (await chrome.tabs.query({})).map((tab) => tab.pendingUrl || tab.url))).some((url) => url.includes("bread.test"))));
});
