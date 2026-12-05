/**
 * What the agents are told about cleaning up what a test creates: the
 * planner's done schema and prompt, the generator's instructions for a
 * test whose plan has cleanup steps, and the healer's opening for a
 * cleanup repair, which reads the generator's lookup rules as one text.
 */
import { describe, it, expect, beforeAll } from 'vitest'
import { buildGeneratorUserPrompt } from '@server/application/agents/prompts/generator.js'
import { buildHealerUserPrompt } from '@server/application/agents/prompts/healer.js'
import { CLEANUP_LOOKUP_RULES } from '@server/application/agents/prompts/playwrightCodeRules.js'
import { buildPlannerSystemPrompt } from '@server/application/agents/prompts/planner.js'
import { getPlannerDoneTool } from '@server/application/mcp/tools/done.planner.js'

const base = { appName: 'app', baseUrl: 'https://example.test', projectName: 'Chromium', hints: [], verifiedExamples: [] }
const remove = [
  { perform: 'Find the employee by name', expect: [], observedLocators: [{ kind: 'role' as const, selector: 'row' }] },
  { perform: 'Delete it and confirm', expect: [] },
]

describe('the generator', () => {
  it('is shown the cleanup steps and told to note the create before the save and clean up after the test', () => {
    const prompt = buildGeneratorUserPrompt({
      ...base,
      testCase: { name: 'Add a new employee', file: 'tests/add.spec.ts', mcpSteps: [{ perform: 'Save', expect: [] }], cleanupSteps: remove },
    })
    expect(prompt).toContain('## Cleaning up what this test creates')
    expect(prompt).toContain('1. Find the employee by name\n   Observed locator: role=row')
    expect(prompt).toContain('2. Delete it and confirm')
    expect(prompt).toContain('Just before the step that submits the save, call `noteCreateAttempt(')
    expect(prompt).toContain('never after the success check')
    expect(prompt).toContain('await cleanUpAfterTest({')
    // An exact match, so Casey-1 never finds Casey-10.
    expect(prompt).toContain("page.getByRole('cell', { name, exact: true })")
    expect(prompt).toContain('match the name exactly')
    expect(prompt).toContain('put no `expect` inside `exists` or `remove`')
  })

  it('is told the lookup searches for the record itself, never trusting the page the test left, and waits for the search to settle', () => {
    const prompt = buildGeneratorUserPrompt({
      ...base,
      testCase: { name: 'Add a new employee', file: 'tests/add.spec.ts', mcpSteps: [{ perform: 'Save', expect: [] }], cleanupSteps: remove },
    })
    expect(prompt).toContain('It never trusts the page the test left, which may still be loading')
    expect(prompt).toContain('waits for the search to settle')
    expect(prompt).toContain('so that second look searches afresh too')
    // The example does it: a full address, a search, and a wait on the row or "no results".
    expect(prompt).toContain("await page.goto('https://app.example.test/employees')")
    expect(prompt).toContain(".or(page.getByText('No records found')).first().waitFor()")
    expect(prompt).not.toMatch(/exists: async \(name\) => \(await rowOf\(name\)\.count\(\)\) > 0/)
    // And exploration sees each cleanup step working, like any other step.
    expect(prompt).toContain('In your plan, add the cleanup as items and see each one working in the browser')
    expect(prompt).not.toContain('not items to be seen working')
  })

  it('is told the lookup searches as the test does, suggestion included, and to run it as written before writing it', () => {
    const prompt = buildGeneratorUserPrompt({
      ...base,
      testCase: { name: 'Add a new employee', file: 'tests/add.spec.ts', mcpSteps: [{ perform: 'Save', expect: [] }], cleanupSteps: remove },
    })
    expect(prompt).toContain('`exists` finds the record the same way the test itself does')
    expect(prompt).toContain('including picking the matching suggestion when the field offers suggestions as you type')
    expect(prompt).toContain('run `exists` exactly as you will write it, with `browser_run_code_unsafe`')
    expect(prompt).toContain('see it return `true`. Then do the removal steps and run it again: it must return `false`')
    expect(prompt).toContain('the lookup, run as written, returning `true` for the record you created')
  })

  it('is told to say when the test deletes the record itself, the only case a missing record is gone', () => {
    const prompt = buildGeneratorUserPrompt({
      ...base,
      testCase: { name: 'Add and delete a holiday', file: 'tests/h.spec.ts', mcpSteps: [{ perform: 'Delete', expect: [] }], cleanupSteps: remove },
    })
    expect(prompt).toContain('call `noteRemoved(<the same name>)` right after that delete')
    expect(prompt).toContain('reads as "not confirmed" unless the test said it removed it')
  })

  it('is told the cleanup may run after the tests that need the record, from a copy without the test\'s own steps', () => {
    const prompt = buildGeneratorUserPrompt({
      ...base,
      testCase: { name: 'Create an employee', file: 'tests/c.spec.ts', mcpSteps: [{ perform: 'Save', expect: [] }], cleanupSteps: remove, stateId: 'employee:exists' },
    })
    expect(prompt).toContain('right after the test, or, when other tests need the record, once they have all finished. The cleanup is written the same way either way.')
    expect(prompt).toContain('use nothing in it that the test\'s body sets up: it may run without the test\'s own steps')
    expect(prompt).not.toContain('nothing else uses')
  })

  it('tells a test that reads a value from a prerequisite to say when it deletes that test\'s record', () => {
    const reads = buildGeneratorUserPrompt({
      ...base,
      testCase: {
        name: 'Delete an employee', file: 'tests/d.spec.ts', mcpSteps: [{ perform: 'Delete', expect: [] }],
        plannedDataFields: [{ key: 'employeeName', value: 'Casey', source: 'check', from: { stateId: 'employee:exists', key: 'employeeName' } }],
      } as never,
    })
    expect(reads).toContain('## When this test deletes a prerequisite\'s record')
    expect(reads).toContain('call `noteRemoved(<its name>)` right after the delete')
    const plain = buildGeneratorUserPrompt({ ...base, testCase: { name: 'Search', file: 'tests/s.spec.ts', mcpSteps: [] } })
    expect(plain).not.toContain('deletes a prerequisite')
  })

  it('is told nothing about cleanup for a test with no cleanup steps, or a sign-in step', () => {
    const plain = buildGeneratorUserPrompt({ ...base, testCase: { name: 'Search', file: 'tests/s.spec.ts', mcpSteps: [] } })
    expect(plain).not.toContain('Cleaning up')
    const signIn = buildGeneratorUserPrompt({ ...base, testCase: { name: 'Sign in as Admin', file: 'tests/_fixtures/a.spec.ts', mcpSteps: [], type: 'fixture', cleanupSteps: remove } })
    expect(signIn).not.toContain('Cleaning up')
  })
})

describe('the generator\'s input', () => {
  it('hands cleanup steps to every test that plans them, asking the one rule with the run\'s chains', async () => {
    const { readFileSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    const generator = readFileSync(fileURLToPath(new URL('../generator.ts', import.meta.url)), 'utf8')
    // The steps are shown with each saved path joined to the run's address.
    expect(generator).toMatch(/testPlansCleanup\(testCase, isRequired\(testCase\._id\)\) \? \{ cleanupSteps: stepsWithFullAddresses\(testCase\.cleanupSteps \?\? \[\], runAddress\) \}/)
    // Required unless the chains say otherwise. Required or not, the rule's
    // answer is truthy, so a test another test needs still writes its cleanup.
    expect(generator).toMatch(/requiredTests = runChains\.required/)
    expect(generator).toMatch(/const isRequired = \(id: string\): boolean => !requiredTests \|\| requiredTests\.has\(id\)/)
    // And the spec contract refuses a spec that leaves the cleanup out.
    expect(generator).toMatch(/const contractOf = \(\) => evaluateSpecContract\(scriptPath, \{[^}]*plansCleanup: testPlansCleanup\(testCase, isRequired\(testCase\._id\)\)/)
    expect(generator.match(/const contract = contractOf\(\)/g)).toHaveLength(2)
  })
})

describe('whether a test cleans up', () => {
  it('is the one rule: cleanup steps, no note, not a sign-in step; and when, from whether another test requires it', async () => {
    const { testPlansCleanup } = await import('@server/db/models/testCleanup.js')
    expect(testPlansCleanup({ cleanupSteps: [{}] }, false)).toBe('after-test')
    expect(testPlansCleanup({ cleanupSteps: [] }, false)).toBe(false)
    expect(testPlansCleanup({ cleanupSteps: [{}], noCleanupReason: 'Archived only.' }, false)).toBe(false)
    expect(testPlansCleanup({ cleanupSteps: [{}], type: 'fixture' }, false)).toBe(false)
    expect(testPlansCleanup({ cleanupSteps: [{}], type: 'fixture', stateId: 'employee:created' }, true)).toBe(false)
    // A Provides label nothing requires cleans up right after the test; once
    // a test requires it, its data is removed after the pass's tests.
    expect(testPlansCleanup({ cleanupSteps: [{}], stateId: 'employee:created' }, false)).toBe('after-test')
    expect(testPlansCleanup({ cleanupSteps: [{}], stateId: 'employee:created' }, true)).toBe('after-pass')
    // Being required means nothing without a label of its own.
    expect(testPlansCleanup({ cleanupSteps: [{}] }, true)).toBe('after-test')
  })

  it('finds the required tests from the links of every test the chains hold', async () => {
    const { requiredTestIds } = await import('@server/db/models/testCleanup.js')
    expect([...requiredTestIds([
      { _id: 'create', dependencies: ['sign-in'] },
      { _id: 'update', dependencies: ['sign-in', 'create'] },
      { _id: 'reused', dependencies: [] },
    ])].sort()).toEqual(['create', 'sign-in'])
  })
})

describe('the planner', () => {
  let system = ''
  beforeAll(async () => {
    system = (await buildPlannerSystemPrompt(undefined, 'Chromium')).body
  })

  it('can plan cleanup steps, or say why there are none, in done', () => {
    const props = (getPlannerDoneTool().function.parameters as unknown as { properties: { plan: { properties: { suites: { items: { properties: { tests: { items: { properties: Record<string, { description?: string }> } } } } } } } } })
      .properties.plan.properties.suites.items.properties.tests.items.properties
    expect(props.cleanupSteps!.description).toContain('find the record by the exact name this run typed')
    expect(props.cleanupSteps!.description).toContain('never relying on the page the test ends on')
    expect(props.noCleanupReason!.description).toContain('no way to delete')
  })

  it('is told when to plan a cleanup, including on a prerequisite test, and only on the test that creates the record', () => {
    expect(system).toContain('## Cleaning up what a test creates')
    expect(system).toContain('A prerequisite test that creates a record plans a cleanup too.')
    expect(system).toContain('its cleanup runs once, after every test that needs the record has finished, so plan steps that find and delete the record in the state those tests leave it')
    expect(system).toContain('A test that only changes a record, such as one that makes an employee active, creates nothing')
    expect(system).not.toContain('nothing requires yet cleans up like any other')
    expect(system).toContain('searching for that name the way the test itself finds it, picking the matching suggestion when the search field offers them, never relying on the page the test ends on')
  })
})

describe('the healer, on a cleanup repair', () => {
  const repair = (testFailed?: boolean) => buildHealerUserPrompt({
    appName: 'app',
    failure: {
      file: 'tests/add.spec.ts',
      testName: 'Add a new employee',
      error: testFailed ? 'locator.click: Timeout 5000ms exceeded' : "The test passed, but its cleanup couldn't confirm it removed what the test created.",
      ...(testFailed ? { failedLine: 12 } : {}),
      kind: 'cleanup',
      cleanup: {
        unconfirmed: [{ record: 'Casey-1', reason: 'not-found' }, { record: 'Casey-2', reason: 'still-there' }],
        ...(testFailed ? { testFailed: true } : {}),
      },
    },
    scriptCode: 'test.afterEach(async () => {})',
  })

  it('opens with the records not confirmed and why, in plain words, never as a failing test', () => {
    const prompt = repair()
    expect(prompt.startsWith("Fix the cleanup of this Playwright test. This test passed, but its cleanup couldn't confirm it removed what the test created:")).toBe(true)
    expect(prompt).toContain("- \"Casey-1\": the lookup (`exists`) couldn't find it")
    expect(prompt).toContain('- "Casey-2": the lookup still found it after `remove`')
    expect(prompt).not.toContain('Fix this failing Playwright test')
    expect(prompt).not.toContain('**Error:**')
    expect(prompt).not.toContain('classify every issue across categories')
  })

  it('says it may change only the cleanup hook\'s function and the name passed to noteCreateAttempt', () => {
    expect(repair()).toContain('You may change only two things: the function inside the `test.afterEach` cleanup, and the name passed to `noteCreateAttempt(...)`.')
  })

  it('says what the noted name may be, and to keep noteRemoved out of the cleanup', () => {
    expect(repair()).toContain('Pass it a name such as `data.firstName`')
    expect(repair()).toContain('Don\'t use `noteRemoved` in the cleanup')
  })

  it('reads the same lookup rules the generator writes by', () => {
    const generator = buildGeneratorUserPrompt({
      ...base,
      testCase: { name: 'Add a new employee', file: 'tests/add.spec.ts', mcpSteps: [{ perform: 'Save', expect: [] }], cleanupSteps: remove },
    })
    expect(generator).toContain(CLEANUP_LOOKUP_RULES)
    expect(repair()).toContain(CLEANUP_LOOKUP_RULES)
  })

  it('on a retry whose check failed the test, says an earlier change broke it, with the error', () => {
    const prompt = repair(true)
    expect(prompt.startsWith("Fix the cleanup of this Playwright test. This test's cleanup couldn't confirm it removed")).toBe(true)
    expect(prompt).toContain('**An earlier change to the cleanup made the test fail:**\n<<<OUTSIDE TEXT: error from the run>>>\nlocator.click: Timeout 5000ms exceeded\n<<<END OUTSIDE TEXT: error from the run>>>\n**Failed Line:** 12')
    // The heal loop put the saved script back after that check.
    expect(prompt).toContain('That change was undone, so the script is back as it was saved.')
  })

  it("leaves an ordinary failure's opening as it was", () => {
    const prompt = buildHealerUserPrompt({
      appName: 'app',
      failure: { file: 'tests/a.spec.ts', testName: 'a', error: 'boom', failedLine: 3 },
      scriptCode: 'x',
    })
    expect(prompt.startsWith('Fix this failing Playwright test:')).toBe(true)
    expect(prompt).toContain('**Error:**\n<<<OUTSIDE TEXT: error from the run>>>\nboom\n<<<END OUTSIDE TEXT: error from the run>>>\n**Failed Line:** 3')
    expect(prompt).not.toContain(CLEANUP_LOOKUP_RULES)
  })
})

