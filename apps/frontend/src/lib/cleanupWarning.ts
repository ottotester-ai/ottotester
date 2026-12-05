/**
 * The words for a cleanup OttoTester couldn't confirm, on the Runs page.
 *
 * A test that creates data removes it after itself. When the run couldn't
 * confirm a removal, the line under the run's numbers says how many tests
 * may have left data, and each such test's row names what to check. The
 * two read the same results, so the rule for which tests count lives here
 * once. Every other outcome (cleaned up, nothing to clean up, already
 * gone) shows nothing.
 *
 * The words are fixed. They are built only from the names the tests typed,
 * which the run cut to a set length, never from an error's own text.
 */
import { listInWords } from '@/lib/utils'
import type { TestCleanupWithoutResult, TestResult } from '@/types'

/** The most of a record's name the page shows, as the server's
 * `TEST_CLEANUP_RECORD_MAX`. Records are told apart by their full name;
 * only what is shown is cut. */
const SHOWN_NAME_MAX = 60

/** A record's name as the page shows it. */
export function shownName(record: string): string {
  return record.slice(0, SHOWN_NAME_MAX)
}

/** The records a test's cleanup couldn't confirm it removed, from every
 * pass of the run, by full name. Empty for a test with nothing to warn
 * about. */
export function unconfirmedRecords(result: Pick<TestResult, 'cleanup'>): string[] {
  return [...new Set((result.cleanup?.unconfirmed ?? []).map(u => u.record))]
}

/** The tests that left a record but have no result row, leaving out any a
 * row already counts. */
function withoutRow(
  results: ReadonlyArray<Pick<TestResult, 'name'>> | undefined,
  withoutResult: readonly TestCleanupWithoutResult[] | undefined,
): TestCleanupWithoutResult[] {
  const named = new Set((results ?? []).map(r => r.name))
  return (withoutResult ?? []).filter(w => !named.has(w.test) && w.records.length > 0)
}

/** How many tests in a run may have left data: each row with a record it
 * couldn't confirm, counted once however many passes left one, and each
 * test that stopped before it had a row. */
export function testsThatMayHaveLeftData(
  results: ReadonlyArray<Pick<TestResult, 'name' | 'cleanup'>> | undefined,
  withoutResult?: readonly TestCleanupWithoutResult[],
): number {
  return (results ?? []).filter(r => unconfirmedRecords(r).length > 0).length + withoutRow(results, withoutResult).length
}

/** The line under the run's numbers. */
export function leftDataLine(count: number): string {
  return `${count} ${count === 1 ? 'test' : 'tests'} may have left data`
}

/** The line's hover text. A test with no row is named here, with its
 * records, since there is no row to carry its note. */
export function leftDataLineHover(
  count: number,
  results?: ReadonlyArray<Pick<TestResult, 'name'>>,
  withoutResult?: readonly TestCleanupWithoutResult[],
): string {
  const noRow = withoutRow(results, withoutResult)
  const opener = `OttoTester couldn't confirm it removed what ${count === 1 ? 'this test' : 'these tests'} made.`
  if (noRow.length === 0) return `${opener} ${count === 1 ? "The test's row names it." : "Each test's row names it."}`
  const named = noRow.map(w => `"${w.test}" stopped before it reported, so check that ${listInWords(w.records.map(shownName))} ${w.records.length === 1 ? 'was' : 'were'} removed.`)
  const rows = count - noRow.length
  const rest = rows === 0 ? '' : rows === 1 ? " The other test's row names it." : " Each other test's row names it."
  return `${opener} ${named.join(' ')}${rest}`
}

/** The note on a test's row. Every name goes in it, inline, so each can
 * be copied straight from the row; none is kept for hover text. */
export function checkRemovedNote(records: readonly string[]): string {
  return `Check that ${listInWords(records.map(shownName))} ${records.length === 1 ? 'was' : 'were'} removed`
}

/** The note's hover text. */
export function checkRemovedHover(records: readonly string[]): string {
  return records.length === 1
    ? `OttoTester tried to remove ${shownName(records[0]!)} but couldn't confirm it's gone. If it's still in the app, delete it by hand. This doesn't change the test's result.`
    : `OttoTester tried to remove ${listInWords(records.map(shownName))} but couldn't confirm they're gone. If they're still in the app, delete them by hand. This doesn't change the test's result.`
}
