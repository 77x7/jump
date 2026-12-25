#!/usr/bin/env node
/**
 * After installing: the search shortcut is really assigned, and a page shows
 * the shortcuts, including any that Chrome left unset.
 *
 * Usage (after `pnpm build`): xvfb-run -a node tests/e2e/first-run.mjs
 */
import path from "node:path";
import { artifactDir, run, sleep, waitFor } from "./harness.mjs";

await run({}, async (browser, check) => {
  const { context, welcome, worker, id } = browser;
  const commands = await (await worker()).evaluate(async () => Object.fromEntries((await chrome.commands.getAll()).map(({ name, shortcut }) => [name, shortcut])));
  check("Chrome assigned the default search shortcut", commands["open-palette"] === "Alt+P", commands);
  check("the first-run page opened", Boolean(welcome));
  if (!welcome) return;
  check("it shows the assigned keys", await waitFor(async () => (await welcome.textContent("dl"))?.includes("Alt+P")), await welcome.textContent("body"));
  check("it has no warning when all are set", (await welcome.locator(".warning").count()) === 0);
  await welcome.setViewportSize({ width: 900, height: 640 });
  await welcome.screenshot({ path: path.join(artifactDir, "welcome.png") });

  const settings = await context.newPage();
  await settings.goto("chrome://extensions/");
  await settings.evaluate((extensionId) => chrome.developerPrivate.updateExtensionCommand({ extensionId, commandName: "open-palette", keybinding: "" }), id);
  await sleep(200);
  await settings.close();
  await welcome.reload();
  check("it warns about an unset shortcut", await waitFor(async () => (await welcome.locator(".warning").count()) === 1), await welcome.textContent("body"));
  await welcome.screenshot({ path: path.join(artifactDir, "welcome-unset.png") });
  await welcome.click("button");
  check("its button opens Chrome's shortcut page", await waitFor(() => context.pages().some((page) => page.url().startsWith("chrome://extensions/shortcuts"))), context.pages().map((page) => page.url()));
});
