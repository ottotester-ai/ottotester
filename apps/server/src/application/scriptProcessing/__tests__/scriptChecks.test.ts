/**
 * The shared readers behind the script content checks: the test
 * declarations and skip calls, the two questions about a URL pattern's
 * alternatives, which test a finding is in, and what an edit adds. Each
 * has one home in `scriptProcessing/`, and these pin that every caller
 * still gets the answer it got from its own copy.
 */
import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import { checkProposedSteps, checkScript, fixProblemsMessage, occurrencesAdded, planNotSavedMessage, scriptCheckContextOf, stoppingOccurrences, type ScriptCheckContext } from '../outputChecks.js'
import { hasLiveTest, isSkipCall, parseSpec, testDeclarations } from '../testDeclarations.js'
import { hasAnyAlternative, patternTokens, spansAlternatives } from '../urlChecks.js'

const WHOLE = "await expect(page.locator('body')).toBeVisible()"
const test = (title: string, body = '', how = 'test') => `${how}('${title}', async ({ page }) => {\n  await page.goto('/')\n  ${body}\n})\n`

/** The skip calls the kept-checks reader finds, as it walks a script. */
function skipCalls(source: string): number {
  const sf = parseSpec(source)
  let n = 0
  const walk = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isSkipCall(node, sf)) n++
    ts.forEachChild(node, walk)
  }
  walk(sf)
  return n
}

describe('the shared reader of tests and skips', () => {
  // Each caller keeps its own question. The heal audit asks whether test "A"
  // is still a bare `test(...)`; the kept-checks reader asks how many calls
  // skip a test or a step. Each row is today's answer from each.
  const rows: Array<[string, string, boolean, number]> = [
    ['a removed test', test('B'), false, 0],
    ['a skip inside the target test', test('A', 'test.skip()'), true, 1],
    ['a conditional skip', test('A', "test.skip(browserName === 'webkit', 'not on webkit')"), true, 1],
    ['a skip in another test', `${test('A')}${test('B', 'test.fixme()')}`, true, 1],
    ['the target test declared skipped', test('A', '', 'test.skip'), false, 1],
    ['testInfo marking the step to fail', test('A', 'testInfo.fail()'), true, 1],
  ]
  it.each(rows)('%s', (_case, source, live, skips) => {
    expect(hasLiveTest(source, 'A')).toBe(live)
    expect(skipCalls(source)).toBe(skips)
  })

  it('names each test by its suites and title, and leaves a skip call out', () => {
    const source = `test.describe('Orders', () => {\n${test('t', 'test.skip(true, "later")')}})\ntest.describe('Refunds', () => {\n${test('t')}})\n`
    expect(testDeclarations(source).map(d => d.identity)).toEqual(['Orders › t', 'Refunds › t'])
  })
})

describe('the two questions about a URL pattern', () => {
  const ask = (source: string) => {
    const tokens = patternTokens(source)
    return { any: hasAnyAlternative(tokens), whole: spansAlternatives(tokens) }
  }
  it('tells an alternative in a group from one across the whole pattern', () => {
    expect(ask('\\/(?:orders|refunds)\\/1')).toEqual({ any: true, whole: false })
    expect(ask('orders|refunds')).toEqual({ any: true, whole: true })
  })
  it('reads a pipe in a set or escaped as the pipe itself', () => {
    expect(ask('a[|]b')).toEqual({ any: false, whole: false })
    expect(ask('a\\|b')).toEqual({ any: false, whole: false })
    expect(ask('\\/orders\\/[0-9]+')).toEqual({ any: false, whole: false })
  })
})

describe('checkScript', () => {
  it('only records a finding outside any test, or in a test whose name another shares', () => {
    const helper = `async function look(page) {\n  ${WHOLE}\n}\n`
    const twice = `${test('A', WHOLE)}${test('A')}`
    expect(checkScript(helper + test('B')).map(f => f.decision)).toEqual(['record'])
    expect(checkScript(twice).map(f => [f.test, f.decision])).toEqual([[undefined, 'record']])
    expect(checkScript(test('A', WHOLE)).map(f => [f.test, f.decision])).toEqual([['A', 'stop']])
  })

  it("treats as many of a check as the team's checks hold as theirs, in order, and any more as the writer's", () => {
    const two = test('A', `${WHOLE}\n  ${WHOLE}`)
    expect(checkScript(two, { team: { wholePageVisible: 1 } }).map(f => f.decision)).toEqual(['record', 'stop'])
  })

  it.each([
    "await expect(page.locator('main')).toBeVisible()",
    "await expect(page.locator('#root')).toBeVisible()",
    "await expect(page.locator('#app')).toBeVisible()",
    "await expect(page.locator('#__next')).toBeVisible()",
    "await expect(page.getByRole('main')).toBeVisible()",
  ])("stops a check that the app's shell is visible: %s", (check) => {
    expect(checkScript(test('A', check)).map(f => [f.id, f.test, f.decision])).toEqual([['wholePageVisible', 'A', 'stop']])
  })

  it.each([
    "await expect(page.locator('main table')).toBeVisible()",
    "await expect(page.getByRole('main', { name: 'Results' })).toBeVisible()",
    "await expect(page.getByRole('main').getByRole('table')).toBeVisible()",
  ])('leaves a check inside the shell alone: %s', (check) => {
    expect(checkScript(test('A', check))).toEqual([])
  })

  it("records a team's own check that the app's shell is visible, in a kept test", () => {
    const shell = "await expect(page.locator('#root')).toBeVisible()"
    expect(checkScript(test('A', shell), { team: { wholePageVisible: 1 } }).map(f => f.decision)).toEqual(['record'])
  })

  it("doesn't let a check outside any test use up one of the team's", () => {
    const helper = `async function look(page) {\n  ${WHOLE}\n}\n`
    expect(checkScript(helper + test('A', WHOLE), { team: { wholePageVisible: 1 } }).map(f => [f.test, f.decision]))
      .toEqual([[undefined, 'record'], ['A', 'record']])
  })
})

describe('a check on the sign-in page', () => {
  const LOGIN = "await expect(page.getByRole('heading', { name: 'Login' })).toBeVisible()"
  const planSteps = (check = 'The employee list shows') => [{ perform: 'the employee list shows', expect: [{ kind: 'freeform', text: check }] }]
  const inStep = (check: string, name = 'PIM employee list') =>
    `test('${name}', async ({ page }) => {\n  await test.step('the employee list shows', async () => {\n    ${check}\n  })\n})\n`
  const decide = (code: string, context: ScriptCheckContext) =>
    checkScript(code, { context }).filter(f => f.id === 'signInPageCheck').map(f => f.decision)

  it('is stopped in a test about another page, in a step matched to its plan step', () => {
    expect(decide(inStep(LOGIN), { planSteps: planSteps() })).toEqual(['stop'])
  })

  it.each([
    ['in a real sign-in step', inStep(LOGIN), { signInStep: true, planSteps: planSteps() }],
    ['in a test whose name says it signs out', inStep(LOGIN, 'Signs out of PIM'), { planSteps: planSteps() }],
    ['when its plan step checks being signed in', inStep(LOGIN), { planSteps: planSteps('The user is signed in') }],
    ['when its step matches no plan step', inStep(LOGIN), { planSteps: [{ perform: 'something else', expect: [] }] }],
    ['with no plan steps', inStep(LOGIN), {}],
  ])('is recorded %s', (_, code, context) => {
    expect(decide(code, context)).toEqual(['record'])
  })

  it('reads a data setup step, a fixture with a state, as an ordinary test', () => {
    const context = scriptCheckContextOf({ type: 'fixture', role: 'Admin', stateId: 'employee:made', mcpSteps: planSteps() })
    expect(context.signInStep).toBe(false)
    expect(decide(inStep(LOGIN), context)).toEqual(['stop'])
    expect(scriptCheckContextOf({ type: 'fixture', role: 'Admin', mcpSteps: planSteps() }).signInStep).toBe(true)
  })

  it('reads a file under tests/_fixtures/ as a sign-in step when there is no row, with either separator', () => {
    expect(scriptCheckContextOf(undefined, 'tests/_fixtures/admin.spec.ts').signInStep).toBe(true)
    expect(scriptCheckContextOf(undefined, 'tests\\_fixtures\\admin.spec.ts').signInStep).toBe(true)
    expect(scriptCheckContextOf(undefined, 'tests/pim.spec.ts').signInStep).toBe(false)
    expect(scriptCheckContextOf(undefined).signInStep).toBe(false)
  })

  it('finds a negated or hidden Login heading not at all', () => {
    expect(decide(inStep("await expect(page.getByRole('heading', { name: 'Login' })).not.toBeVisible()"), { planSteps: planSteps() })).toEqual([])
    expect(decide(inStep("await expect(page.getByRole('heading', { name: 'Login' })).toBeHidden()"), { planSteps: planSteps() })).toEqual([])
  })

  it('counts a pattern name that matches, and not a name it can\'t read', () => {
    expect(decide(inStep("await expect(page.getByRole('heading', { name: /log ?in/i })).toBeVisible()"), { planSteps: planSteps() })).toEqual(['stop'])
    expect(decide(inStep("await expect(page.getByRole('heading', { name: heading })).toBeVisible()"), { planSteps: planSteps() })).toEqual([])
  })
})

describe('a check the person typed in the run\'s request', () => {
  const BODY = "await expect(page.locator('body')).toBeVisible()"
  // The test's saved row, as the generator and healer read it on any run.
  const row = (requested?: boolean) => ({
    type: 'test',
    mcpSteps: [
      { perform: 'Open PIM', expect: [{ kind: 'visible', target: 'the page body', value: true, ...(requested ? { requested } : {}) }] },
      { perform: 'Save the employee', expect: [{ kind: 'visible', target: 'the saved notice', value: true }] },
    ],
  })
  const inStep = (title: string, check = BODY) =>
    `test('Add an employee', async ({ page }) => {\n  await test.step('${title}', async () => {\n    ${check}\n  })\n})\n`
  const decide = (code: string, context: ScriptCheckContext) =>
    checkScript(code, { context }).filter(f => f.id === 'wholePageVisible').map(f => f.decision)

  it('is recorded, not stopped, in the step whose saved check is marked, read from the row alone', () => {
    expect(decide(inStep('Open PIM'), scriptCheckContextOf(row(true)))).toEqual(['record'])
  })

  it('is stopped in another step, in a step not matched, and when nothing is marked', () => {
    expect(decide(inStep('Save the employee'), scriptCheckContextOf(row(true)))).toEqual(['stop'])
    expect(decide(`test('Add an employee', async ({ page }) => {\n  ${BODY}\n})\n`, scriptCheckContextOf(row(true)))).toEqual(['stop'])
    expect(decide(inStep('Open PIM'), scriptCheckContextOf(row()))).toEqual(['stop'])
  })

  it('lets a repair keep the check in its step, but stops one it adds in another step', () => {
    const twoSteps = (second: string) =>
      `test('Add an employee', async ({ page }) => {\n  await test.step('Open PIM', async () => {\n    ${BODY}\n  })\n  await test.step('Save the employee', async () => {\n    ${second}\n  })\n})\n`
    const context = scriptCheckContextOf(row(true))
    const before = twoSteps("await expect(page.getByText('Saved')).toBeVisible()")
    expect(stoppingOccurrences(occurrencesAdded(before, twoSteps("await expect(page.getByText('Saved')).toBeVisible()"), context))).toEqual([])
    expect(stoppingOccurrences(occurrencesAdded(before, twoSteps(BODY), context)).map(a => a.id)).toEqual(['wholePageVisible'])
  })
})

describe('occurrencesAdded', () => {
  it('compares each test on its own and the code outside tests by count', () => {
    const before = `${test('A', WHOLE)}${test('B')}`
    expect(stoppingOccurrences(occurrencesAdded(before, `${test('A')}${test('B', WHOLE)}`)))
      .toEqual([{ id: 'wholePageVisible', test: 'B', before: 0, after: 1, stops: true }])
    expect(occurrencesAdded(before, `${test('A', `await page.reload()\n  ${WHOLE}`)}${test('B')}`)).toEqual([])
    // Outside any test: counted, never a stop.
    const added = occurrencesAdded(before, `async function look(page) {\n  ${WHOLE}\n}\n${before}`)
    expect(added).toEqual([{ id: 'wholePageVisible', before: 0, after: 1, stops: false }])
    expect(stoppingOccurrences(added)).toEqual([])
  })
})

describe('fixProblemsMessage', () => {
  it("words a plan's refusal as before", () => {
    expect(planNotSavedMessage({ fix: 'Fix the tests below', items: ['- "A": it checks nothing.'] }))
      .toBe('The plan was not saved. Fix the tests below, then call done again:\n- "A": it checks nothing.')
    expect(planNotSavedMessage({ why: 'it has no tests', fix: 'Add one', note: 'Keep it short' }))
      .toBe('The plan was not saved: it has no tests. Add one, then call done again. Keep it short.')
  })

  it("words the proposer's retry through the same builder", () => {
    const { note } = checkProposedSteps([{ name: 'Opens', steps: [{ perform: 'open the page', expect: [] }] }])
    expect(note).toMatch(/^These proposed tests can't fail when the feature is broken\. Fix each one as it says, then answer again with every candidate:\n- /)
  })

  it('gives each kind of output its own next step', () => {
    expect(fixProblemsMessage({ what: 'The edit was not made', fix: 'Leave it out', nextStep: 'make the edit again' }))
      .toBe('The edit was not made. Leave it out, then make the edit again.')
  })
})

describe('a yes-or-no check around the script\'s own function', () => {
  const YES_NO = 'await expect.poll(async () => isOrdered(await page.getByRole(\'cell\').allInnerTexts())).toBe(true)'
  const code = `const isOrdered = (values: string[]) => values.every((v, i) => i === 0 || values[i - 1]! <= v)\n${test('A', YES_NO)}`

  it('stops the script, as a check that can\'t fail does', () => {
    expect(checkScript(code).map(f => [f.id, f.test, f.decision])).toEqual([['yesNoCheck', 'A', 'stop']])
  })

  it('is only recorded when its function may return more than true or false', () => {
    const rows = `async function readRows(page: any): Promise<string[]> { return page.getByRole('row').allInnerTexts() }\n${test('A', 'expect(await readRows(page)).toEqual(false)')}`
    expect(checkScript(rows).map(f => [f.id, f.decision])).toEqual([['yesNoCheck', 'record']])
  })

  it('is only recorded in a test made from a team\'s own that already had it', () => {
    expect(checkScript(code, { team: { yesNoCheck: 1 } }).map(f => f.decision)).toEqual(['record'])
  })
})
