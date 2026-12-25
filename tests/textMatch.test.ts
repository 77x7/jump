import assert from "node:assert/strict";
import test from "node:test";
import { buildSearchResults, searchTabs } from "../src/paletteSearch.ts";
import { matchScore } from "../src/textMatch.ts";
import type { PaletteTab, PinnedTab } from "../src/types.ts";

const page = (title: string, hostname = "example.com") => ({ title, hostname, url: `https://${hostname}/` });
const tab = (id: number, title: string, hostname: string, pinned = false): PaletteTab => ({
  ...page(title, hostname), id, windowId: 1, index: id, active: false, windowFocused: true, pinned, audible: false, muted: false,
});

test("finds misspelled words, also while still typing them", () => {
  assert.ok(matchScore(page("Pull requests", "github.com"), "githb") > 0);
  assert.ok(matchScore(page("Inbox (4)"), "inbx") > 0);
  assert.ok(matchScore(page("Pull requests"), "reqests") > 0);
  assert.ok(matchScore(page("Pull requests"), "pull reqe") > 0);
  assert.ok(matchScore(page("Calendar"), "claendar") > 0);
  assert.ok(matchScore(page("Documentation"), "docuemn") > 0);
});

test("does not stretch short or unrelated words", () => {
  assert.equal(matchScore(page("Cat pictures"), "car"), -1);
  assert.equal(matchScore(page("Budget"), "gadget"), -1);
  assert.equal(matchScore(page("Weather"), "leather"), -1);
  assert.equal(matchScore(page("Pull requests"), "pull weather"), -1);
});

test("finds initials and ignores accents and case", () => {
  assert.ok(matchScore(page("Quarterly plan - Docs"), "qp") > 0);
  assert.equal(matchScore(page("Café Zoë"), "cafe zoe"), 1000);
  assert.equal(matchScore(page("CAFE"), "café"), 1000);
});

test("ranks exact, word start, inside a word, address, then typo", () => {
  const scores = [
    matchScore(page("mail"), "mail"),
    matchScore(page("mail inbox"), "mail"),
    matchScore(page("My mail"), "mail"),
    matchScore(page("Voicemail"), "mail"),
    matchScore({ title: "Inbox", hostname: "a.com", url: "https://a.com/mail" }, "mail"),
    matchScore(page("Maid service"), "mail"),
  ];
  assert.deepEqual([...scores].sort((a, b) => b - a), scores);
  assert.equal(new Set(scores).size, scores.length);
});

test("a pin breaks ties but does not beat a better match", () => {
  const pinnedWeak = tab(1, "Inbox", "test-mail.com", true);
  const exact = tab(2, "test", "a.com");
  assert.deepEqual(searchTabs([pinnedWeak, exact], "test").map(({ id }) => id), [2, 1]);
  assert.deepEqual(searchTabs([exact, pinnedWeak], "").map(({ id }) => id), [1, 2]);
  const closedPin: PinnedTab = { tabId: 9, identity: "https://p.com/", ...page("Old test notes", "p.com") };
  assert.deepEqual(buildSearchResults([exact], "test", [], [], [closedPin]).map(({ kind }) => kind), ["tab", "pinned", "search"]);
});

test("bookmarks follow the web search, without pages already listed", () => {
  const bookmark = (id: string, url: string) => ({ id, title: `Recipe ${id}`, url, folderPath: [] });
  const open = tab(1, "Recipe", "open.com");
  const results = buildSearchResults(
    [open], "recipe", [],
    [{ id: "v", url: "https://both.com/", title: "Recipe both" }],
    [],
    [bookmark("a", open.url), bookmark("b", "https://both.com/"), bookmark("c", "https://c.com/")],
  );
  assert.deepEqual(results.map((result) => result.kind === "bookmark" ? result.bookmark.id : result.kind), ["tab", "search", "b", "c"]);
});
