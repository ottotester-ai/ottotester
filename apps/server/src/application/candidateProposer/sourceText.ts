/**
 * How much of a source's text one call about its proposed tests is given.
 *
 * A file of its own because two jobs read it and neither owns it: reading a
 * Playwright suite, whose rounds are made to fit, and grading, which is shown
 * what the proposal was given. One number for both, so a round that was
 * proposed from whole is graded on whole.
 */

/** The most of a source one call is given, in characters, however much its
 * model takes. It bounds what a call can cost, not what fits: one shared file
 * that imports a whole suite would otherwise fill a very large model's input
 * in every round. It is well above the biggest round of a real suite, whose
 * tests each reach 350,000. */
export const SOURCE_TEXT_MAX_CHARS = 400_000

/** How much of its source a call may carry: what its model has room for, less
 * what it sends beside it, and never more than the most. 0 or less when that
 * leaves no room. Pure. */
export function sourceTextLimit(roomChars: number, besideChars: number): number {
  return Math.min(SOURCE_TEXT_MAX_CHARS, roomChars - besideChars)
}
