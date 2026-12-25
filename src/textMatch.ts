/** How well a query matches a page's title, hostname and URL. Pure. */

export type Matchable = { title: string; hostname: string; url: string };

/** Lower case, without accents: "Café" matches "cafe". */
export function normalizeText(value: string) {
  return value.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

/** Edit distance counting a swap of neighbours as one, or `limit + 1` when above the limit. */
function editDistance(a: string, b: string, limit: number) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let beforePrevious: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        current[j] = Math.min(current[j], beforePrevious[j - 2] + 1);
      }
    }
    beforePrevious = previous;
    previous = current;
  }
  return previous[b.length];
}

/** A misspelled word: same first letter, one typo from 4 letters, two from 8. */
function isTypoOf(token: string, words: string[]) {
  if (token.length < 4) return false;
  const limit = token.length >= 8 ? 2 : 1;
  return words.some((word) => {
    if (word[0] !== token[0] || word.length < token.length - limit) return false;
    // The start of a longer word counts too, so a match shows while typing.
    for (let length = token.length - limit; length <= Math.min(word.length, token.length + limit); length += 1) {
      if (editDistance(token, word.slice(0, length), limit) <= limit) return true;
    }
    return false;
  });
}

const splitWords = (value: string) => value.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

function prepare(page: Matchable) {
  const title = normalizeText(page.title);
  const hostname = normalizeText(page.hostname);
  const url = normalizeText(page.url);
  return {
    title, hostname, url,
    words: splitWords(`${title} ${hostname}`),
    initials: splitWords(title).map((word) => word[0]).join(""),
  };
}

// Kept per page object, so typing does not prepare every tab again per letter.
// The objects are never changed in place; a new tab list has new ones.
const prepared = new WeakMap<Matchable, ReturnType<typeof prepare>>();

function preparedText(page: Matchable) {
  let text = prepared.get(page);
  if (!text) prepared.set(page, text = prepare(page));
  return text;
}

/** 1000 (exact) down to 100 (misspelled); -1 when it does not match. */
export function matchScore(page: Matchable, query: string) {
  const normalized = normalizeText(query.trim());
  const { title, hostname, url, words, initials } = preparedText(page);
  if (title === normalized || hostname === normalized) return 1000;
  if (title.startsWith(normalized) || hostname.startsWith(normalized)) return 800;
  if (words.some((word) => word.startsWith(normalized))) return 700;
  if (title.includes(normalized)) return 600;
  if (hostname.includes(normalized)) return 500;
  if (url.includes(normalized)) return 300;
  const tokens = normalized.split(/\s+/).filter(Boolean);
  const searchable = `${title} ${hostname} ${url}`;
  if (tokens.length > 1 && tokens.every((token) => searchable.includes(token))) return 200;
  // Initials: "qp" finds "Quarterly plan".
  if (normalized.length >= 2 && initials.startsWith(normalized)) return 150;
  if (tokens.length > 0 && tokens.every((token) => searchable.includes(token) || isTypoOf(token, words))) return 100;
  return -1;
}
