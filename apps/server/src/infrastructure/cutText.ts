/**
 * Cutting a long text, and the one marker that says a text was cut.
 *
 * Kept at the top of `infrastructure/`, beside `pathSafety.ts`, because two
 * unrelated suppliers of text use it: the results reporter, which cuts a
 * test's saved error, and the AI client, which cuts a supplier's error
 * message. The run log reads the marker (`wasCut`) to say a text it shows
 * was cut. One marker means a cut made in either place reads as a cut
 * everywhere. Before this, the AI client ended a cut with "…", which the
 * run log couldn't tell from a message that happened to end that way.
 */

/** What a cut text ends with. */
export const CUT_MARKER = '... [truncated]'

/**
 * `s` cut to `maxLen` characters, with `CUT_MARKER` after it, or `s` as
 * it is when it fits. Characters, not bytes: JavaScript's string length is
 * a fast stand-in, and a few extra bytes for a multi-byte tail are fine.
 */
export function truncateString(s: string, maxLen: number): string {
  if (!s) return s
  if (s.length <= maxLen) return s
  return s.slice(0, maxLen) + CUT_MARKER
}

/** Whether `s` ends with the cut marker (`truncateString`). */
export function wasCut(s: string): boolean {
  return s.endsWith(CUT_MARKER)
}
