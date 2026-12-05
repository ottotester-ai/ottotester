/**
 * The issue list's search rules, shared by the issue list screen and the
 * server's tracker searches.
 *
 * ## Why this is here
 *
 * The server turns what a person typed into a tracker search, and the screen
 * highlights the words that were searched and says which one issue was asked
 * for. Two copies of these rules had already drifted: the server kept at most
 * 20 words, while the screen highlighted every word typed. This package is
 * imported by both, which is the case its own docstring reserves it for, as
 * `roleList.ts` does for role names.
 */

/** The most words one search sends to a tracker. */
export const MAX_SEARCH_WORDS = 20

/**
 * The words of a search-box text, with everything that could act as query
 * syntax in a tracker's search language taken out: only letters, digits
 * and apostrophes are kept, so no qualifier (`repo:`), quote, bracket,
 * wildcard or leading minus survives, and the operators AND, OR and NOT
 * are dropped. At most {@link MAX_SEARCH_WORDS}, so what the screen marks
 * is what was searched. Each tracker still builds its own clause from them.
 */
export function searchWordsOf(text: string): string[] {
  return text
    .replace(/[^\p{L}\p{N}'\s]/gu, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter((w) => w !== '' && !/^(AND|OR|NOT)$/.test(w))
    .slice(0, MAX_SEARCH_WORDS)
}

/** The issue number a search-box text names (`7`, `#7`), as its
 * digits. Null for anything else. */
export function issueNumberSearched(text: string): string | null {
  return /^#?(\d{1,9})$/.exec(text.trim())?.[1] ?? null
}

/**
 * The issue key a search-box text names, in capitals (`SHOP-12`), when its
 * project is one of `projectKeys`. Null otherwise, including for text shaped
 * like a key of a project the app doesn't read (`UTF-8`), which is searched
 * as words instead. `projectKeys` are in capitals.
 */
export function issueKeySearched(text: string, projectKeys: readonly string[]): string | null {
  const key = /^([A-Za-z][A-Za-z0-9_]*)-(\d{1,9})$/.exec(text.trim())
  if (!key || !projectKeys.includes(key[1]!.toUpperCase())) return null
  return `${key[1]!.toUpperCase()}-${key[2]}`
}

/**
 * What to tell a person when a tracker asked OttoTester to wait before
 * searching again, naming the tracker. The one wording for the issue list,
 * the filter check and the screen's own fallback.
 */
export function trackerBusyMessage(trackerName: string): string {
  return `${trackerName} limits how often OttoTester can search. Try again in a minute.`
}
