/**
 * What the hover tips on the Tests page's two tab counts say.
 *
 * Each count leaves something out that the person can see elsewhere, so
 * each tip starts with the number and says what it counts. The Active
 * number counts tests only, while its list also shows fixtures, such as a
 * sign-in, so the list can be longer than the number. The Proposed number
 * counts only the proposed tests still waiting for a test script.
 *
 * "Fixture" here is the maintainer's choice, over the plain-language
 * rule that would say "setup step": it is the word on the list's own
 * pill for these rows, so the tip names what the person sees beside it.
 *
 * Kept apart from the page so every wording, singular and plural, can be
 * checked without drawing the page. A tip is null when there is nothing to
 * explain, and the shared Tooltip then shows nothing.
 */

/** "1 fixture", "3 fixtures". */
function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

/**
 * The tip on the Active tab. `fixtures` is every row the number leaves out:
 * sign-in helpers and the other setup steps, the rows the list marks
 * "fixture". Null when there are none, since the number then matches the
 * list, and when there are no tests, since the number isn't shown.
 */
export function activeCountTip(tests: number, fixtures: number): string | null {
  if (tests === 0 || fixtures === 0) return null
  return `${count(tests, 'test', 'tests')}, not counting ${count(fixtures, 'fixture', 'fixtures')}. `
    + 'A fixture signs in or gets things ready before the tests run.'
}

/**
 * The tip on the Proposed tab. `waiting` is the proposed tests
 * with no test script yet in this variant, which is the number shown.
 * `withTests` is the rest, whose tests already have a script and so are on
 * the Active tab. Null when nothing is waiting, since the number isn't shown.
 */
export function proposedCountTip(waiting: number, withTests: number, variantName: string): string | null {
  if (waiting === 0) return null
  const first = waiting === 1
    ? `1 proposed test doesn't have a test script yet in ${variantName}.`
    : `${waiting} proposed tests don't have a test script yet in ${variantName}.`
  if (withTests === 0) return first
  const rest = withTests === 1
    ? 'The other one already has a test on the Active tab.'
    : `The other ${withTests} already have tests on the Active tab.`
  return `${first} ${rest}`
}
