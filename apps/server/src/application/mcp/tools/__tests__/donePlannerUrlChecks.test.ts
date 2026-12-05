/**
 * The planner's `done` check on URL checks: a `url_matches` whose parameter
 * value is one of that test's data values goes back, because it passes on a
 * longer value and can't follow the data.
 */
import { describe, expect, it } from 'vitest'
import { planUrlDataProblems } from '@server/application/scriptProcessing/outputChecks.js'

interface Field { key: string; value?: string; kind?: string; source?: string }
const KEYWORD: Field = { key: 'searchKeyword', value: 'desk lamp', source: 'fill' }

function plan(expectClauses: unknown[], plannedDataFields: Field[] | undefined = [KEYWORD], extra: Record<string, unknown> = {}) {
  return { suites: [{ name: 's', tests: [{ name: 'Finds a lamp', steps: [{ perform: 'Open', expect: [] }, { perform: 'Search', expect: expectClauses }], plannedDataFields, ...extra }] }] }
}
const matches = (pattern: string) => ({ kind: 'url_matches', pattern })

describe('planUrlDataProblems (criterion 5)', () => {
  it.each(['/search?query=desk+lamp', '/search?query=desk%20lamp', 'query=desk%20lamp', '/search\\?query=desk\\+lamp(&|$)', '/search?tab=all&query=desk+lamp'])(
    'refuses %s, naming the test, the step, the field and the parameter', pattern => {
      expect(planUrlDataProblems(plan([matches(pattern)]))).toBe(
        'The plan was not saved. Fix the URL checks below, then call done again:\n'
        + '- "Finds a lamp", step 2: its url_matches holds the value of the data field "searchKeyword" in the URL parameter "query". '
        + 'Check that parameter with {"kind":"url_param_equals","param":"query","value":"desk lamp"}, and keep a url_matches for the rest of the address if the page matters.')
    })

  it('looks at cleanup steps too', () => {
    const p = plan([], [KEYWORD], { cleanupSteps: [{ perform: 'Clear', expect: [matches('?query=desk+lamp')] }] })
    expect(planUrlDataProblems(p)).toContain('cleanup step 1')
  })

  it.each([
    ['a fixed parameter', [matches('/search?tab=details')]],
    ['a part that stops inside the value', [matches('/search?query=desk')]],
    ['a value that is longer', [matches('/search?query=desk+lamps')]],
    ['the value in the path', [matches('/desk lamp')]],
    ['the right kind', [{ kind: 'url_param_equals', param: 'query', value: 'desk lamp' }, matches('/search')]],
    ['a whole address, which says it exactly', [{ kind: 'url_equals', value: '/search?query=desk+lamp' }]],
    ['text that is not a URL check', [{ kind: 'freeform', text: 'the address has query=desk+lamp' }]],
  ])('keeps %s', (_, clauses) => {
    expect(planUrlDataProblems(plan(clauses))).toBeNull()
  })

  it('counts only data the test types or checks: not a file, a value handed on, or one character', () => {
    for (const field of [
      { ...KEYWORD, kind: 'file' },
      { ...KEYWORD, source: 'handOn' },
      { key: 'searchKeyword', source: 'fill' },
    ]) expect(planUrlDataProblems(plan([matches('/search?query=desk+lamp')], [field]))).toBeNull()
    expect(planUrlDataProblems(plan([matches('/search?page=2')], [{ key: 'page', value: '2' }]))).toBeNull()
  })

  it("reads each test's own data, and any shape without failing", () => {
    const other = { suites: [{ tests: [{ name: 'a', steps: [{ expect: [matches('?query=desk+lamp')] }] }, { name: 'b', plannedDataFields: [KEYWORD], steps: [] }] }] }
    expect(planUrlDataProblems(other)).toBeNull()
    for (const odd of [undefined, {}, { suites: [{}] }, { suites: [{ tests: [{ plannedDataFields: 'x', steps: [null] }] }] }]) {
      expect(planUrlDataProblems(odd)).toBeNull()
    }
  })
})
