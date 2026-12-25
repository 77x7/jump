import assert from "node:assert/strict";
import test from "node:test";
import { parseStoredSettings } from "../src/settings.ts";
import { normalizeSite, thumbnailAllowed } from "../src/thumbnails.ts";

test("reads a site from a name or a full address", () => {
  assert.equal(normalizeSite(" Bank.com "), "bank.com");
  assert.equal(normalizeSite("https://www.bank.com/login?x=1"), "bank.com");
  assert.equal(normalizeSite("my.bank.com/path"), "my.bank.com");
  assert.equal(normalizeSite("two words"), "");
  assert.equal(normalizeSite(""), "");
});

test("a blocked site covers its subdomains and nothing else", () => {
  const settings = { showThumbnails: true, thumbnailBlocklist: ["bank.com"] };
  assert.equal(thumbnailAllowed(settings, "https://bank.com/"), false);
  assert.equal(thumbnailAllowed(settings, "https://www.bank.com/"), false);
  assert.equal(thumbnailAllowed(settings, "https://login.bank.com/a"), false);
  assert.equal(thumbnailAllowed(settings, "https://notbank.com/"), true);
  assert.equal(thumbnailAllowed({ ...settings, showThumbnails: false }, "https://notbank.com/"), false);
});

test("stored block lists are cleaned, and thumbnails default to on", () => {
  assert.equal(parseStoredSettings({}).showThumbnails, true);
  assert.deepEqual(parseStoredSettings({}).thumbnailBlocklist, []);
  assert.deepEqual(
    parseStoredSettings({ thumbnailBlocklist: ["www.a.com", "a.com", 4, "not a site", "b.org"] }).thumbnailBlocklist,
    ["a.com", "b.org"],
  );
});

test("pins no longer keep the icon address of older versions", () => {
  const [pin] = parseStoredSettings({
    pinnedTabs: [{ tabId: 1, identity: "https://a.com/", url: "https://a.com/", title: "A", hostname: "a.com", faviconUrl: "https://a.com/i.png" }],
  }).pinnedTabs;
  assert.equal("faviconUrl" in pin, false);
});
