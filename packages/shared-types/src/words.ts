/**
 * Plain-words helpers shared by the screens and the server.
 *
 * ## Why this is here
 *
 * Both sides write sentences that list names: the Tests page lists the
 * tests a test needs, and the server's block reason lists the deleted
 * tests a test still needs (ADR 0041). Two copies of the joining rule
 * would sooner or later make the same list read differently in two
 * places. This package is already imported by both, the case its own
 * docstring reserves it for.
 */

/** "A", "A and B", "A, B and C": a list of names as a sentence says it. */
export function listInWords(items: readonly string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

/**
 * A number of seconds as people read it: "45 seconds", "120 seconds (2
 * minutes)", "200 seconds (3 minutes 20 seconds)".
 *
 * Seconds first, because the settings that name these times are entered
 * in seconds; the minutes are there so a reader doesn't have to divide.
 * The run settings' hover texts and the run page's reason for stopping
 * both use it, so a limit reads the same on both.
 */
export function secondsInWords(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
  if (total < 60) return unit(total, 'second')
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  const inMinutes = rest === 0 ? unit(minutes, 'minute') : `${unit(minutes, 'minute')} ${unit(rest, 'second')}`
  return `${unit(total, 'second')} (${inMinutes})`
}
