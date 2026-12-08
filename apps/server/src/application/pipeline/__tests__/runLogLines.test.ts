/**
 * The run log's line for a test that didn't end well: the stage and
 * result words, the test, the plan step by its number and words, what the
 * app did and what to do next, all in fixed words, and never the error's
 * or the AI's own text.
 */
import { describe, it, expect } from 'vitest'
import {
  failedTestLine,
  lineStepOf,
  notRepairedLine,
  repairedLine,
  runLogLine,
  RUN_LOG_RESULTS,
  RUN_LOG_STAGES,
  scriptChangeSaid,
} from '../runLogLines.js'
import { planStepOfTitle } from '@server/application/scriptProcessing/outputChecks.js'
import { renderAssertion, typedAssertionSchema } from '@server/db/models/mcpStep.js'

const plan = [
  { perform: 'Open the loans page', expect: [] },
  { perform: 'Type "Grace" into the Borrower field', expect: [] },
  { perform: 'Pick "Returned" in Status', expect: [] },
  { perform: 'Click Search', expect: [{ kind: 'visible', target: 'the results table', value: true }] },
]

describe('runLogLine', () => {
  it('joins the stage, result, test, step and words with " · "', () => {
    expect(runLogLine({ stage: 'run', result: 'failed', test: 'Filter loans', step: { number: 2, words: 'Open the page' }, said: ['a', 'b'] }))
      .toBe('run · failed · test: Filter loans · step 2: Open the page · a · b')
  })

  it('leaves out what it isn\'t given, and puts a multi-line name on one line', () => {
    expect(runLogLine({ stage: 'repair', result: 'done', said: ['x'] })).toBe('repair · done · x')
    expect(runLogLine({ stage: 'run', result: 'passed', test: 'Two\n  lines' })).toBe('run · passed · test: Two lines')
  })

  it('cuts long step words', () => {
    const line = runLogLine({ stage: 'run', result: 'failed', step: { number: 1, words: 'w'.repeat(500) } })
    expect(line.length).toBeLessThan(150)
    expect(line.endsWith('…')).toBe(true)
  })

  it('has the fixed stage and result words', () => {
    expect(RUN_LOG_STAGES).toEqual(['setup', 'plan', 'write', 'run', 'repair', 'review', 'finish'])
    expect(RUN_LOG_RESULTS).toContain('error')
    expect(RUN_LOG_RESULTS).toContain('not-repaired')
    expect(RUN_LOG_RESULTS).toContain('app-down')
  })
})

describe('planStepOfTitle', () => {
  it('names the plan step whose action titles the script\'s step, with quote marks read alike', () => {
    expect(planStepOfTitle(plan, "Type 'Grace' into the Borrower field")).toEqual({ number: 2, words: 'Type "Grace" into the Borrower field' })
  })

  it('names a step by its first check when that titles the script\'s step', () => {
    const check = { kind: 'visible', target: 'the results table', value: true }
    const words = renderAssertion(typedAssertionSchema.parse(check))
    expect(planStepOfTitle([{ perform: 'Open it' }, { expect: [check] }], words)).toEqual({ number: 2, words })
  })

  it('names none when no step, or two different steps, have the title', () => {
    expect(planStepOfTitle(plan, 'Something else')).toBeUndefined()
    expect(planStepOfTitle([{ perform: 'Click Save' }, { perform: 'Type a name' }, { perform: 'Click Save' }], 'Click Save')).toBeUndefined()
  })
})

describe('lineStepOf', () => {
  it('is the plan step, a step not in the plan, no plan, or nothing', () => {
    expect(lineStepOf('Click Search', plan)).toEqual({ number: 4, words: 'Click Search' })
    expect(lineStepOf('Wait for the spinner', plan)).toBe('not-in-plan')
    expect(lineStepOf('Click Search', undefined)).toBe('no-plan')
    expect(lineStepOf('Click Search', [])).toBe('no-plan')
    expect(lineStepOf(undefined, plan)).toBeUndefined()
  })
})

describe('failedTestLine', () => {
  const failed = { name: 'Filter loans by date', status: 'failed', failedStep: 'Pick "Returned" in Status' }

  it('names the test, the plan step, what the app did and what to do next', () => {
    expect(failedTestLine('run', { ...failed, failureKind: 'selector-not-found' }, plan)).toBe(
      'run · failed · test: Filter loans by date · step 3: Pick "Returned" in Status · ' +
      "the step's element never appeared · look at step 3 in the app, then edit the step or the test")
  })

  it('gives each kind of failure its own result word and next action', () => {
    expect(failedTestLine('run', { ...failed, failureKind: 'navigation-error' }, plan)).toContain("run · failed · test: Filter loans by date · step 3: Pick \"Returned\" in Status · the page didn't load · check the page's address in step 3")
    expect(failedTestLine('run', { ...failed, failureKind: 'assertion-failure' }, plan)).toContain("a check didn't hold · compare what step 3 checks with what the app shows")
    expect(failedTestLine('run', { ...failed, failureKind: 'timeout' }, plan)).toMatch(/^run · error · .* · the test ran out of time · look at what step 3 waits for in the app$/)
    expect(failedTestLine('run', { ...failed, failureKind: 'network-error' }, plan)).toMatch(/^run · app-down · .* · couldn't reach the app · check the app is running, then run again$/)
    expect(failedTestLine('repair', { ...failed, failureKind: 'unknown' }, plan)).toMatch(/^repair · error · .* · it stopped with an error · open the test's result for the full error$/)
  })

  it('says "a step not in the plan" for a step the plan doesn\'t have, and "the step" in its next action', () => {
    expect(failedTestLine('run', { ...failed, failedStep: 'Wait for the spinner', failureKind: 'selector-not-found' }, plan)).toBe(
      'run · failed · test: Filter loans by date · a step not in the plan · ' +
      "the step's element never appeared · look at the step in the app, then edit the step or the test")
  })

  it('names no step when none failed, and reads a missing kind as an error', () => {
    expect(failedTestLine('run', { name: 'T', status: 'failed' }, plan)).toBe(
      "run · error · test: T · it stopped with an error · open the test's result for the full error")
  })

  it('is nothing for a test that passed or was skipped', () => {
    expect(failedTestLine('run', { name: 'T', status: 'passed' }, plan)).toBeUndefined()
    expect(failedTestLine('run', { name: 'T', status: 'skipped' }, plan)).toBeUndefined()
  })

  it('never says the error\'s own words', () => {
    const line = failedTestLine('run', { ...failed, failureKind: 'assertion-failure', error: 'Expected "s3cret-value"' } as never, plan)
    expect(line).not.toContain('s3cret-value')
  })
})

describe('the repair lines', () => {
  it('says repaired only with the re-run passing', () => {
    expect(repairedLine('Filter loans')).toBe('repair · repaired · test: Filter loans · the re-run passed, so the repaired script is saved')
  })

  it('once the tries are over, names each try\'s change, the step and what to do next', () => {
    expect(notRepairedLine({
      test: 'Filter loans',
      failedStep: 'Pick "Returned" in Status',
      failureKind: 'selector-not-found',
      planSteps: plan,
      tries: ['changed the page address in step 1', 'changed how an element is found in step 3'],
    })).toBe(
      'repair · not-repaired · test: Filter loans · step 3: Pick "Returned" in Status · ' +
      "the step's element never appeared · " +
      'tried 2 times: changed the page address in step 1, then changed how an element is found in step 3 · ' +
      'look at step 3 in the app, then edit the step or the test')
    expect(notRepairedLine({ test: 'T', tries: ['changed the script'] })).toContain('tried once: changed the script')
  })
})

describe('scriptChangeSaid', () => {
  const before = [
    "test('Filter loans', async ({ page }) => {",
    "  await test.step('Open the loans page', async () => {",
    "    await page.goto(appUrl('/loans'))",
    '  })',
    "  await test.step('Pick \"Returned\" in Status', async () => {",
    "    await page.getByPlaceholder('Status').click()",
    "    await expect(page.getByText('Returned')).toBeVisible()",
    '  })',
    '})',
  ].join('\n')

  it('names the kind of change and the plan step it was in', () => {
    const after = before.replace("appUrl('/loans')", "appUrl('/web/loans')")
    expect(scriptChangeSaid(before, after, plan)).toBe('changed the page address in step 1')
  })

  it('names several kinds in a fixed order, with their steps', () => {
    const after = before
      .replace("page.getByPlaceholder('Status')", "page.getByLabel('Status')")
      .replace("appUrl('/loans')", "appUrl('/web/loans')")
      .replace("toBeVisible()", "toBeVisible({ timeout: 10000 })")
    expect(scriptChangeSaid(before, after, plan)).toBe('changed the page address in step 1, a check in step 3 and how an element is found in step 3')
  })

  it('names the kind without a step for a step not in the plan', () => {
    const added = "  await test.step('Wait for the spinner', async () => {\n    await page.goto(appUrl('/x'))\n  })\n"
    const after = before.replace("  await test.step('Pick", `${added}  await test.step('Pick`)
    expect(scriptChangeSaid(before, after, plan)).toBe('changed the page address')
  })

  it('says "changed the script" when no changed line shows a known kind, and ignores comments', () => {
    expect(scriptChangeSaid(before, before.replace("})\n})", "})\n  const unused = 1\n})"), plan)).toBe('changed the script')
    expect(scriptChangeSaid(before, `// why\n${before}`, plan)).toBe('changed the script')
  })

  it('says "made no change" for the same script or none', () => {
    expect(scriptChangeSaid(before, before, plan)).toBe('made no change')
    expect(scriptChangeSaid(before, null, plan)).toBe('made no change')
  })

  it('never says the script\'s own words', () => {
    const after = before.replace("getByText('Returned')", "getByText('s3cret-value')")
    expect(scriptChangeSaid(before, after, plan)).not.toContain('s3cret-value')
  })
})
