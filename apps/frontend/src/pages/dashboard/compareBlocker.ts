/**
 * Why the Compare button on the Compare runs screen is off, in words.
 *
 * One function decides both things: whether a selection can be compared,
 * and the first reason it can't. The controls use it to turn Compare on
 * and to show the reason line, and the page uses it to check a selection
 * read from the URL. One copy of the rules means the button and a shared
 * link can't disagree about what counts as a valid comparison.
 *
 * It reads plain strings, never a date box. A browser's date box hands
 * over an empty string while a date is only partly typed, and some
 * browsers fill the untyped parts with today's date in gray, so the box
 * can look finished while the page has nothing. Keeping the rules on
 * strings means a different date field can replace the browser's box
 * later without touching this file.
 */
import type { ComparisonAxis } from '@/types'

/** The names the screen gives the two sides. The reason line uses the
 * same words as the labels above each picker. */
export const SIDE_LABEL = { a: 'Baseline (A)', b: 'Compare to (B)' } as const

/** The draft the controls hold. Dates are `YYYY-MM-DD`, or '' when the
 * box has no full date yet. */
export interface CompareDraft {
  axis: ComparisonAxis
  relA: string
  relB: string
  aFrom: string
  aTo: string
  bFrom: string
  bTo: string
}

/**
 * `waiting`: Compare needs something not entered yet (shown gray).
 * `wrong`: something entered can't be compared (shown red).
 */
export interface CompareBlocker {
  tone: 'waiting' | 'wrong'
  message: string
}

/** A date the server can read: a four-digit year. A browser date box
 * takes years of five or more digits, which the server refuses. */
const FULL_DATE = /^\d{4}-\d{2}-\d{2}$/

/** True when a `YYYY-MM-DD` date is on the calendar. A browser date box
 * only produces real dates, but a link can carry `2026-02-31`, which the
 * server would quietly move to March 3 and so compare the wrong days. */
function isRealDate(value: string): boolean {
  const [y, m, d] = value.split('-').map(Number)
  const at = new Date(Date.UTC(y, m - 1, d))
  return at.getUTCFullYear() === y && at.getUTCMonth() === m - 1 && at.getUTCDate() === d
}

/**
 * The first reason the draft can't be compared, or null when it can.
 * Only one reason is returned, in a fixed order, so the line never
 * jumps between problems as the person types:
 *   release: A blank, B blank, both the same;
 *   date: an empty box, then a year that isn't four digits, then a day
 *   not on the calendar (each in the order A start, A end, B start,
 *   B end), then A reversed, B reversed.
 */
export function compareBlocker(d: CompareDraft): CompareBlocker | null {
  if (d.axis === 'release') {
    const a = d.relA.trim()
    const b = d.relB.trim()
    if (!a) return { tone: 'waiting', message: `Pick a release for ${SIDE_LABEL.a}.` }
    if (!b) return { tone: 'waiting', message: `Pick a release for ${SIDE_LABEL.b}.` }
    if (a === b) return { tone: 'wrong', message: 'Pick two different releases.' }
    return null
  }

  const boxes = [
    { value: d.aFrom, side: SIDE_LABEL.a, part: 'start' },
    { value: d.aTo, side: SIDE_LABEL.a, part: 'end' },
    { value: d.bFrom, side: SIDE_LABEL.b, part: 'start' },
    { value: d.bTo, side: SIDE_LABEL.b, part: 'end' },
  ]
  const empty = boxes.find(x => x.value === '')
  if (empty) {
    return {
      tone: 'waiting',
      message: `${empty.side} needs ${empty.part === 'start' ? 'a start' : 'an end'} date. Type every part, or pick it from the calendar.`,
    }
  }
  const badYear = boxes.find(x => !FULL_DATE.test(x.value))
  if (badYear) {
    return { tone: 'wrong', message: `${badYear.side} ${badYear.part} date needs a four-digit year.` }
  }
  const notReal = boxes.find(x => !isRealDate(x.value))
  if (notReal) {
    return { tone: 'wrong', message: `${notReal.side} ${notReal.part} date isn't on the calendar.` }
  }
  // With four-digit years, comparing the text puts dates in order.
  if (d.aFrom > d.aTo) return { tone: 'wrong', message: `${SIDE_LABEL.a} ends before it starts.` }
  if (d.bFrom > d.bTo) return { tone: 'wrong', message: `${SIDE_LABEL.b} ends before it starts.` }
  return null
}
