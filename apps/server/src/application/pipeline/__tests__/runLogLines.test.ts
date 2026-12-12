/**
 * The run log's line for a test that didn't end well: the stage and
 * result words, the test, the plan step by its number and words, what the
 * app did and what to do next, in fixed words. An error's own text, when
 * there is one, goes on the lines under them, as it was written.
 */
import { describe, it, expect } from 'vitest'
import {
  notSeenLine,
  notWrittenLine,
  refusedNotWrittenLine,
  sentBackLine,
  writeStoppedLine,
  stillNotCompilingLine,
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

  it("puts the test's Playwright error under the fixed words, line breaks kept and color codes gone", () => {
    const error = '\u001b[31mError: expect(locator).toHaveText(expected)\u001b[39m\n\nExpected: "Returned"\nReceived: "Open"'
    expect(failedTestLine('run', { ...failed, failureKind: 'assertion-failure', error }, plan)).toBe(
      'run · failed · test: Filter loans by date · step 3: Pick "Returned" in Status · ' +
      "a check didn't hold · compare what step 3 checks with what the app shows\n" +
      'Error: expect(locator).toHaveText(expected)\n\nExpected: "Returned"\nReceived: "Open"')
  })

  it("says where the rest is when the saved error was already cut, since the run's report keeps it", () => {
    const line = failedTestLine('run', { name: 'T', status: 'failed', error: 'Error: a long call log... [truncated]' }, plan)
    expect(line).toBe("run · error · test: T · it stopped with an error · open the test's result for the full error\n" +
      "Error: a long call log… (cut: the full text is in the run's files)")
  })
})

describe("an error's own text", () => {
  it('is cut at 10,000 characters, saying where the rest is only when that is true', async () => {
    const { errorText, LINE_TEXT_LIMIT } = await import('../runLogLines.js')
    const long = 'x'.repeat(LINE_TEXT_LIMIT + 50)
    expect(errorText(long, true)).toBe(`${'x'.repeat(LINE_TEXT_LIMIT)}… (cut: the full text is in the run's files)`)
    expect(errorText(long, false)).toBe(`${'x'.repeat(LINE_TEXT_LIMIT)}… (cut)`)
    expect(errorText('x'.repeat(LINE_TEXT_LIMIT), false)).toBe('x'.repeat(LINE_TEXT_LIMIT))
    expect(errorText('', true)).toBeUndefined()
    expect(errorText('  \n ', true)).toBeUndefined()
  })

  it('names a file that did not compile from the run folder, with the line, and the message under it', async () => {
    const { loadErrorParts, runLogLine } = await import('../runLogLines.js')
    expect(runLogLine(loadErrorParts({ message: "SyntaxError: Unexpected token (12:5)\n\n> 12 |   await page.goto('/login'\n     |     ^", file: 'tests/login.spec.ts', line: 12 }))).toBe(
      "run · error · tests/login.spec.ts:12 didn't compile or load · fix the test at that line and run it again\n" +
      "SyntaxError: Unexpected token (12:5)\n\n> 12 |   await page.goto('/login'\n     |     ^")
    expect(runLogLine(loadErrorParts({ message: 'Error: no such file' }))).toBe(
      "run · error · a test file didn't compile or load · fix the test at that line and run it again\nError: no such file")
  })

  it("takes the server's folders out of paths, the run's folder first", async () => {
    const { trimServerPaths } = await import('../runLogLines.js')
    const runDir = '/srv/app/data/runs/r1'
    expect(trimServerPaths(`at ${runDir}/tests/login.spec.ts:12:5`, runDir, '/srv/app')).toBe('at tests/login.spec.ts:12:5')
    expect(trimServerPaths('at /srv/app/node_modules/x/index.js:3', runDir, '/srv/app')).toBe('at node_modules/x/index.js:3')
    expect(trimServerPaths('C:\\runs\\r1\\tests\\a.spec.ts', 'C:\\runs\\r1', '/srv/app')).toBe('tests\\a.spec.ts')
    // A root of one character is never trimmed, and a page path is left alone.
    expect(trimServerPaths('opened /login', undefined, '/')).toBe('opened /login')
  })

  it("masks anything shaped like a key, in every kind of error text", async () => {
    const { errorText, failedTestParts, loadErrorParts, runLogLine, supplierSaid } = await import('../runLogLines.js')
    // A made-up key, joined at run time so the secret scan never sees a key shape.
    const fakeKey = ['sk', 'proj', 'fake'.repeat(4)].join('-')
    expect(errorText(supplierSaid(new Error(`Incorrect API key provided: ${fakeKey}`)), false)).toBe('The AI supplier said: Incorrect API key provided: sk-***')
    expect(runLogLine(failedTestParts('run', { name: 'T', status: 'failed', error: `Error: got ${fakeKey}` }, undefined)!)).toMatch(/\nError: got sk-\*\*\*$/)
    expect(runLogLine(loadErrorParts({ message: `const key = '${fakeKey}'` }))).toMatch(/\nconst key = 'sk-\*\*\*'$/)
    expect(supplierSaid(new Error(''))).toBeUndefined()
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

describe('the write lines', () => {
  it("says all of one try's reasons in one line", () => {
    expect(sentBackLine('Sort loans', [{ check: 'contract', summary: 'The script failed its checks: its cleanup calls are missing (2)' }, { check: 'values', count: 1 }], 'rewrite'))
      .toBe('write · refused · test: Sort loans · the script failed its checks: its cleanup calls are missing (2) · the script uses 1 value not in its plan or Test Data · writing it again')
  })

  it("names the write tool's own reason for a try that wrote no script", () => {
    expect(sentBackLine('Sort loans', { check: 'no-script', refused: 'test.step() required' }, 'rewrite')).toBe('write · refused · test: Sort loans · the write tool refused the script: it has no test steps · writing it again')
    expect(sentBackLine('Sort loans', { check: 'no-script', refused: 'over-assertion' }, 'rewrite')).toBe('write · refused · test: Sort loans · the write tool refused the script: too many checks for its steps · writing it again')
    expect(sentBackLine('Sort loans', { check: 'no-script', refused: null }, 'rewrite')).toBe('write · refused · test: Sort loans · the try ended without writing a script · writing it again')
  })

  it('says what sent a script back, in fixed words, and whether the next try repairs it', () => {
    expect(sentBackLine('Sort loans', { check: 'contract', summary: "The script failed its checks: it doesn't keep the team's checks" }, 'repair'))
      .toBe("write · refused · test: Sort loans · the script failed its checks: it doesn't keep the team's checks · trying a repair of this script")
    expect(sentBackLine('Sort loans', { check: 'types', errors: 1 }, 'rewrite')).toBe("write · refused · test: Sort loans · the script doesn't compile (1 error) · writing it again")
    expect(sentBackLine('Sort loans', { check: 'values', count: 2 }, 'rewrite')).toBe('write · refused · test: Sort loans · the script uses 2 values not in its plan or Test Data · writing it again')
    expect(sentBackLine('Sort loans', { check: 'no-script' }, 'rewrite')).toBe('write · refused · test: Sort loans · the try ended without writing a script · writing it again')
    expect(sentBackLine('Sort loans', { check: 'contract', summary: undefined }, 'rewrite')).toBe('write · refused · test: Sort loans · the script failed its checks · writing it again')
  })

  it("names the steps whose checks of the team's own the script dropped or changed", () => {
    const summary = "The script failed its checks: it doesn't keep the team's checks (8)"
    expect(sentBackLine('Sort loans', { check: 'contract', summary, teamChecks: { dropped: [2, 3, 5], changed: [4] } }, 'repair'))
      .toBe("write · refused · test: Sort loans · the script failed its checks: it doesn't keep the team's checks (8) · dropped the checks in steps 2, 3 and 5 · changed the checks in step 4 · trying a repair of this script")
    expect(sentBackLine('Sort loans', { check: 'contract', summary, teamChecks: { dropped: [2], changed: [] } }, 'repair'))
      .toBe("write · refused · test: Sort loans · the script failed its checks: it doesn't keep the team's checks (8) · dropped the checks in step 2 · trying a repair of this script")
    // A check no step can be named for leaves just the count.
    expect(sentBackLine('Sort loans', { check: 'contract', summary, teamChecks: { dropped: [], changed: [] } }, 'repair'))
      .toBe("write · refused · test: Sort loans · the script failed its checks: it doesn't keep the team's checks (8) · trying a repair of this script")
  })

  it('names the steps compile errors fall in, where they fall in one', () => {
    expect(sentBackLine('Sort loans', { check: 'types', errors: 8, steps: { numbers: [2, 4], all: true } }, 'rewrite'))
      .toBe("write · refused · test: Sort loans · the script doesn't compile (8 errors, in steps 2 and 4) · writing it again")
    expect(sentBackLine('Sort loans', { check: 'types', errors: 8, steps: { numbers: [2], all: false } }, 'rewrite'))
      .toBe("write · refused · test: Sort loans · the script doesn't compile (8 errors, some in step 2) · writing it again")
    expect(sentBackLine('Sort loans', { check: 'types', errors: 8, steps: { numbers: [], all: false } }, 'rewrite'))
      .toBe("write · refused · test: Sort loans · the script doesn't compile (8 errors) · writing it again")
    expect(stillNotCompilingLine('Sort loans', 3, 1, { numbers: [3], all: true }))
      .toBe("write · error · test: Sort loans · the script still doesn't compile after 3 tries (1 error, in step 3) · it runs anyway, so expect it to fail; run it again, and if it fails the same way, edit the test's plan")
  })

  it('says why the tries stopped early', () => {
    expect(writeStoppedLine('Sort loans', 'same-checks')).toBe('write · refused · test: Sort loans · sent back again for the same checks · no more tries')
    expect(writeStoppedLine('Sort loans', 'repair-wrote-nothing')).toBe('write · refused · test: Sort loans · the repair wrote no script · no more tries')
  })

  it('names the step not seen working by the plan, by its words alone, or as not in the plan', () => {
    expect(notSeenLine('Sort loans', { number: 3, words: 'Page 2 keeps the sort' })).toBe("write · not-seen · test: Sort loans · step 3: Page 2 keeps the sort · OttoTester couldn't see this step working in the app")
    expect(notSeenLine('Sort loans', { words: 'Page 2 keeps the sort' })).toBe("write · not-seen · test: Sort loans · the step \"Page 2 keeps the sort\" · OttoTester couldn't see this step working in the app")
    expect(notSeenLine('Sort loans', undefined)).toBe("write · not-seen · test: Sort loans · a step not in the plan · OttoTester couldn't see this step working in the app")
  })

  it('says what became of a test not written, and what to do next about its step', () => {
    // The step is on the line with its next action, so the line reads on its own.
    expect(notWrittenLine('Sort loans', 'proposed', { number: 3, words: 'Page 2 keeps the sort' })).toBe('write · not-written · test: Sort loans · step 3: Page 2 keeps the sort · sent back to Proposed tests with the reason · edit step 3 of the proposed test, then create it again')
    expect(notWrittenLine('Sort loans', 'removed', undefined)).toBe('write · not-written · test: Sort loans · a step not in the plan · removed the test · check that step in the app, then run again')
    expect(notWrittenLine('Sort loans', 'script', { words: 'Page 2 keeps the sort' })).toBe('write · not-written · test: Sort loans · the step "Page 2 keeps the sort" · kept its saved script and marked the test blocked · check that step in the app, then run again')
    expect(refusedNotWrittenLine('Sort loans', 'The script failed its checks: a check passes on any page'))
      .toBe("write · not-written · test: Sort loans · the script failed its checks: a check passes on any page · run it again, and if it's refused again, edit the test's plan")
  })
})

describe('the lines for runs that stop early and steps that are skipped', () => {
  it('says which review was skipped, why, and what it means, and the run goes on', async () => {
    const { reviewSkippedParts, runLogLine } = await import('../runLogLines.js')
    expect(runLogLine(reviewSkippedParts('plan-quality', { kind: 'call-failed' })))
      .toBe("review · skipped · the plan review didn't run: its AI call failed · this run's plan wasn't reviewed")
    expect(runLogLine(reviewSkippedParts('heal-quality', { kind: 'timed-out' })))
      .toBe("review · skipped · the repair review didn't run: its AI call ran out of time · this run's repairs weren't reviewed")
    expect(runLogLine(reviewSkippedParts('gen-quality', { kind: 'model-unavailable', model: 'openrouter:gone/model' })))
      .toBe("review · skipped · the script review didn't run: its model, openrouter:gone/model, isn't available on this install · this run's new scripts weren't reviewed · pick another model under Global Admin > AI Models > Assignments")
    expect(runLogLine(reviewSkippedParts('something-new', { kind: 'call-failed' })))
      .toBe("review · skipped · a review didn't run: its AI call failed · part of this run wasn't reviewed")
  })

  it('says learning was skipped, and that the results are unchanged', async () => {
    const { learningSkippedParts, runLogLine } = await import('../runLogLines.js')
    expect(runLogLine(learningSkippedParts({ kind: 'call-failed' })))
      .toBe("finish · skipped · learning from this run didn't run: its AI call failed · this run added no hints for later runs; its results are unchanged")
    expect(runLogLine(learningSkippedParts({ kind: 'no-answer' })))
      .toBe("finish · skipped · learning from this run didn't run: its AI model sent no usable answer · this run added no hints for later runs; its results are unchanged")
  })

  it("doesn't say no hints came when another part of learning found some", async () => {
    const { learningSkippedParts, runLogLine } = await import('../runLogLines.js')
    expect(runLogLine(learningSkippedParts({ kind: 'call-failed' }, true)))
      .toBe("finish · skipped · part of learning from this run didn't run: its AI call failed · hints from the rest were still kept; its results are unchanged")
  })

  it('reads why from the error by kind, keeping what the supplier said for a failed call', async () => {
    const { skippedWhyOf } = await import('../runLogLines.js')
    const { ModelUnavailableError } = await import('@server/application/modelVerification/availability.js')
    expect(skippedWhyOf(new ModelUnavailableError('extractor', 'openrouter:gone/model', 'notListed'))).toEqual({ kind: 'model-unavailable', model: 'openrouter:gone/model' })
    const { LlmGateTimeoutError } = await import('@server/infrastructure/llm/index.js')
    const { ExtractorNoAnswerError } = await import('@server/domain/hints/index.js')
    expect(skippedWhyOf(new LlmGateTimeoutError(300_000))).toEqual({ kind: 'timed-out' })
    expect(skippedWhyOf(new ExtractorNoAnswerError())).toEqual({ kind: 'no-answer' })
    // A supplier's words that only mention a time-out are a failed call.
    expect(skippedWhyOf(new Error('upstream said: timeout while ETIMEDOUT'))).toEqual({ kind: 'call-failed', supplierSaid: 'The AI supplier said: upstream said: timeout while ETIMEDOUT' })
    // A key the supplier echoed is masked by its shape when the line shows it (`errorText`).
    expect(skippedWhyOf(new Error('provider said: sk-secret-123 is invalid'))).toEqual({ kind: 'call-failed', supplierSaid: 'The AI supplier said: provider said: sk-secret-123 is invalid' })
  })

  it("shows what the supplier said under a skipped review's or learning's fixed words", async () => {
    const { learningSkippedParts, reviewSkippedParts, runLogLine } = await import('../runLogLines.js')
    const why = { kind: 'call-failed' as const, supplierSaid: 'The AI supplier said: overloaded' }
    expect(runLogLine(reviewSkippedParts('plan-quality', why))).toBe(
      "review · skipped · the plan review didn't run: its AI call failed · this run's plan wasn't reviewed\nThe AI supplier said: overloaded")
    expect(runLogLine(learningSkippedParts(why))).toMatch(/^finish · skipped · learning from this run didn't run: its AI call failed · .*\nThe AI supplier said: overloaded$/)
    expect(runLogLine(reviewSkippedParts('plan-quality', { kind: 'call-failed' }))).not.toContain('\n')
  })

  it('says a run the restart cut off stopped, while it was doing what, and to run it again', async () => {
    const { restartReason, restartStoppedParts, runLogLine } = await import('../runLogLines.js')
    expect(restartReason('generating')).toBe('The server restarted while it was writing tests, so this run stopped. Run it again.')
    expect(restartReason(undefined)).toBe('The server restarted, so this run stopped. Run it again.')
    expect(runLogLine(restartStoppedParts('healing'))).toBe('finish · stopped · the server restarted while this run was repairing tests · run it again')
    expect(runLogLine(restartStoppedParts('nonsense'))).toBe('finish · stopped · the server restarted · run it again')
  })

  it('ends a stopped run with its reason, or fixed words when it has none', async () => {
    const { runCanceledParts, runStoppedParts, runLogLine } = await import('../runLogLines.js')
    expect(runLogLine(runStoppedParts('The app refused the saved login for the "librarian" role. Check that role, then run again.')))
      .toBe('finish · stopped · The app refused the saved login for the "librarian" role. Check that role, then run again')
    expect(runLogLine(runStoppedParts(undefined)))
      .toBe("finish · stopped · the run stopped on an error OttoTester didn't expect · run it again, and if it stops the same way, report it with the run's details")
    expect(runLogLine(runCanceledParts())).toBe('finish · stopped · the run was canceled · run it again for its results')
  })

  it('says a line once per logger', async () => {
    const { logRunLineOnce, learningSkippedParts } = await import('../runLogLines.js')
    const lines: string[] = []
    const log = (_level: string, message: string) => { lines.push(message) }
    logRunLineOnce(log, 'warn', learningSkippedParts({ kind: 'call-failed' }))
    logRunLineOnce(log, 'warn', learningSkippedParts({ kind: 'call-failed' }))
    logRunLineOnce(log, 'warn', learningSkippedParts({ kind: 'timed-out' }))
    expect(lines).toHaveLength(2)
    const other: string[] = []
    logRunLineOnce((_l: string, m: string) => { other.push(m) }, 'warn', learningSkippedParts({ kind: 'call-failed' }))
    expect(other).toHaveLength(1)
  })
})

describe('what an agent does and says', () => {
  it('says each browser step in plain words, with the agent\'s reason after it', async () => {
    const { agentStepParts, browserStepSaid, runLogLine } = await import('../runLogLines.js')
    const line = (tool: string, args: Record<string, unknown>, failed = false) => runLogLine(agentStepParts('write', 'Sign in', tool, args, failed)!)
    expect(line('browser_click', { element: 'Save button', target: 'e45', intent: 'Save the loan' })).toBe('write · did · test: Sign in · clicked "Save button" — Save the loan')
    expect(line('browser_type', { element: 'Borrower', target: 'e4', text: 'Grace', submit: true })).toBe('write · did · test: Sign in · typed "Grace" into "Borrower" and pressed Enter')
    // A page's path only: its query can carry a token.
    expect(line('browser_navigate', { url: 'https://app.test/loans?token=abc#x' })).toBe('write · did · test: Sign in · opened /loans')
    expect(line('browser_click', { element: 'Delete' }, true)).toBe('write · did · test: Sign in · clicked "Delete" · it failed')
    expect(line('browser_verify_text_visible', { text: 'Welcome' })).toBe('write · did · test: Sign in · checked that "Welcome" is shown · it held')
    expect(line('browser_verify_element_visible', { role: 'button', accessibleName: 'Save' }, true)).toBe('write · did · test: Sign in · checked that the button "Save" is shown · it didn\'t hold')
    expect(line('browser_wait_for', { text: 'Loans' })).toBe('write · did · test: Sign in · waited for "Loans" to appear')
    expect(browserStepSaid('browser_select_option', { element: 'Status', values: ['Returned', 'Open'] })).toBe('picked "Returned", "Open" in "Status"')
    expect(browserStepSaid('browser_fill_form', { fields: [{ name: 'Email', type: 'textbox', ref: 'e1', value: 'a@b.test' }] })).toBe('filled "a@b.test" into "Email"')
    // A file by its name only: its folder is the server's.
    expect(browserStepSaid('browser_file_upload', { paths: ['/srv/data/runs/r1/files/receipt.pdf'] })).toBe('chose the file "receipt.pdf"')
    expect(browserStepSaid('browser_handle_dialog', { accept: false })).toBe('dismissed a dialog')
  })

  it('gives no line for a step that only looks', async () => {
    const { agentStepParts } = await import('../runLogLines.js')
    for (const tool of ['browser_snapshot', 'browser_console_messages', 'browser_network_requests', 'browser_evaluate', 'browser_generate_locator', 'browser_take_screenshot', 'done', 'generator_write_test']) {
      expect(agentStepParts('plan', undefined, tool, {}, false)).toBeUndefined()
    }
  })

  it('masks key shapes in what a step quotes, and cuts a long value after masking', async () => {
    const { browserStepSaid } = await import('../runLogLines.js')
    const { registerActiveBearers } = await import('@server/infrastructure/observability/redaction.js')
    // Made-up values, joined at run time so the secret scan never sees a key shape.
    const fakeKey = ['sk', 'proj', 'fake'.repeat(4)].join('-')
    expect(browserStepSaid('browser_type', { element: 'Key', text: fakeKey })).toBe('typed "sk-***" into "Key"')
    const secret = ['Shelf', 'Key', 'not', 'real'].join('-')
    const dispose = registerActiveBearers([secret])
    try {
      const said = browserStepSaid('browser_type', { element: 'Notes', text: `${'x'.repeat(296)}${secret}` })!
      expect(said).not.toContain(secret.slice(0, 3))
    } finally {
      dispose()
    }
  })

  it("puts what the AI wrote under the stage's words, as written, and nothing for a turn with no text", async () => {
    const { agentSaidParts, runLogLine } = await import('../runLogLines.js')
    expect(runLogLine(agentSaidParts('plan', undefined, 'I will open Loans,\nthen sort by date.')!)).toBe('plan · said\nI will open Loans,\nthen sort by date.')
    expect(runLogLine(agentSaidParts('repair', 'Sort loans', 'Fixing the locator.')!)).toBe('repair · said · test: Sort loans\nFixing the locator.')
    expect(agentSaidParts('plan', undefined, '  \n')).toBeUndefined()
  })
})

describe("code an agent runs on the page", () => {
  it('gets a line with its reason, and the code itself stays out', async () => {
    const { agentStepParts, runLogLine } = await import('../runLogLines.js')
    const line = runLogLine(agentStepParts('write', 'Add a loan', 'browser_run_code_unsafe', { code: 'await page.request.delete("/api/loans/7")', intent: 'Remove the loan this test made' }, false)!)
    expect(line).toBe('write · did · test: Add a loan · ran its own code on the page — Remove the loan this test made')
    expect(line).not.toContain('page.request')
  })
})

describe("our own tools that work the page, and what a step's line may show", () => {
  it('gives each tool one line, never the value it typed', async () => {
    const { browserStepSaid } = await import('../runLogLines.js')
    expect(browserStepSaid('fill_from_test_data', { testDataSetId: 's1', column: 'Card number', selector: '#card' })).toBe('typed the Test Data value of "Card number" into "#card"')
    expect(browserStepSaid('fill_login_step', { role: 'admin', selectors: { password: '#pw' }, submit: 'text=Sign in' })).toBe('filled the sign-in form as "admin" and sent it')
    expect(browserStepSaid('sign_in_resolver', { role: 'applicant' })).toBe('signed in as "applicant" with its sign-in helper')
    expect(browserStepSaid('logout', {})).toBe('signed out')
  })

  it("masks a key shape in a page's path, and cuts a server path in the reason to its file name", async () => {
    const { agentStepParts, browserStepSaid, runLogLine } = await import('../runLogLines.js')
    // Made up, joined at run time so the secret scan never sees a key shape.
    const fakeKey = ['sk', 'proj', 'fake'.repeat(4)].join('-')
    expect(browserStepSaid('browser_navigate', { url: `https://app.test/keys/${fakeKey}/edit?x=1` })).toBe('opened /keys/sk-***/edit')
    expect(runLogLine(agentStepParts('write', undefined, 'browser_file_upload', { paths: ['/opt/files/receipt.pdf'], intent: 'Attach /opt/files/receipt.pdf to the loan' }, false)!))
      .toBe('write · did · chose the file "receipt.pdf" — Attach receipt.pdf to the loan')
  })
})

describe("a test's step, as it ends", () => {
  const plan = [{ perform: 'Open the loans page', expect: [] }, { perform: 'Click Search', expect: [] }]

  it('names its plan step, says how it ended and how long it took, with a failed step\'s error under it', async () => {
    const { testStepParts, runLogLine } = await import('../runLogLines.js')
    expect(runLogLine(testStepParts('run', 'Sort loans', { title: 'Click Search', passed: true, durationMs: 1400 }, plan)))
      .toBe('run · passed · test: Sort loans · step 2: Click Search · passed (1.4s)')
    expect(runLogLine(testStepParts('repair', 'Sort loans', { title: 'Click Search', passed: false, durationMs: 5000, error: 'Error: expect(received).toBe(expected)\n\nExpected: "Returned"' }, plan)))
      .toBe('repair · failed · test: Sort loans · step 2: Click Search · failed (5.0s)\nError: expect(received).toBe(expected)\n\nExpected: "Returned"')
  })

  it("names a step the plan doesn't have by its own title, quoted, masked and marked", async () => {
    const { testStepParts, runLogLine } = await import('../runLogLines.js')
    expect(runLogLine(testStepParts('run', 'Sort loans', { title: 'Open the menu', passed: true, durationMs: 300 }, plan)))
      .toBe('run · passed · test: Sort loans · step "Open the menu" (not in the plan) · passed (0.3s)')
    // A made-up key, joined at run time so the secret scan never sees a key shape.
    const fakeKey = ['sk', 'proj', 'fake'.repeat(4)].join('-')
    expect(runLogLine(testStepParts('run', 'Sort loans', { title: `Use ${fakeKey}`, passed: true, durationMs: 300 }, undefined)))
      .toBe('run · passed · test: Sort loans · step "Use sk-***" (its plan wasn\'t found) · passed (0.3s)')
  })
})

describe("a test's step, its plan found but empty", () => {
  it("is marked not in the plan, not as a plan that wasn't found", async () => {
    const { testStepParts, runLogLine } = await import('../runLogLines.js')
    expect(runLogLine(testStepParts('run', 'Imported test', { title: 'Open the menu', passed: true, durationMs: 300 }, [])))
      .toBe('run · passed · test: Imported test · step "Open the menu" (not in the plan) · passed (0.3s)')
  })

  it('masks a secret in a long title before cutting it, so no part of it shows', async () => {
    const { testStepParts, runLogLine } = await import('../runLogLines.js')
    const { registerActiveBearers } = await import('@server/infrastructure/observability/redaction.js')
    // Joined at run time, so the secret scan never sees a value shaped like one.
    const secret = ['Shelf', 'Key', 'not', 'real'].join('-')
    const dispose = registerActiveBearers([secret])
    try {
      const line = runLogLine(testStepParts('run', 'T', { title: `${'x'.repeat(296)}${secret}${'y'.repeat(300)}`, passed: true, durationMs: 1 }, []))
      expect(line).not.toContain(secret.slice(0, 3))
    } finally {
      dispose()
    }
  })
})

describe('plan step words, masked once right after matching', () => {
  it('show no part of a secret where their cut falls, in the line or its saved words', async () => {
    const { lineStepOf, runLogLine, runLogWordsFor, testStepParts } = await import('../runLogLines.js')
    const { registerActiveBearers } = await import('@server/infrastructure/observability/redaction.js')
    // Joined at run time, so the secret scan never sees a value shaped like one.
    const secret = ['Shelf', 'Key', 'not', 'real'].join('-')
    const words = `Type ${'x'.repeat(110)}${secret} into the field`
    const dispose = registerActiveBearers([secret])
    try {
      expect(lineStepOf(words, [{ perform: words, expect: [] }])).toEqual({ number: 1, words: `Type ${'x'.repeat(110)}*** into the field` })
      const parts = testStepParts('run', 'T', { title: words, passed: true, durationMs: 1 }, [{ perform: words, expect: [] }])
      expect(runLogLine(parts)).not.toContain(secret.slice(0, 3))
      expect(runLogWordsFor(parts).stepWords).not.toContain(secret.slice(0, 3))
    } finally {
      dispose()
    }
  })
})
