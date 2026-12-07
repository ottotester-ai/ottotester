/**
 * One Resume pass that both retries and writes tests, run through each step
 * a real pass takes: picking and splitting the batch (`planResumePass`),
 * the generator's own cap on what it writes (`capTestsKeepingDependencies`,
 * the real one), putting the retried scripts in the folder
 * (`writeResumeRetries`), and finding the retries that still failed
 * (`retriesThatFailed`).
 *
 * The case that matters is the limit. The generator adds the plan's other
 * unwritten tests to the list it is given, then caps that list. If it is
 * not told how many slots the retries took, a pass with a limit of two
 * retries one test and still writes two.
 *
 * Not run here: `runGeneratorPhase` itself. Its widening step is inline,
 * so the tests below add the extra unwritten tests to its list the same
 * way, and apply its real cap.
 */
import { describe, it, expect, vi } from 'vitest'
import { planResumePass, writeResumeRetries, retriesThatFailed, selectResumeExecuteScripts, decideRunStep, resumeTargets } from '@server/application/pipeline/resumeBatch.js'
import { capTestsKeepingDependencies } from '@server/application/agents/generator.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import type { ITestScript } from '@server/domain/testScripts/scriptRepository.js'

function testCase(id: string, status: TestCaseRow['status'], createdAt: string, over: Partial<TestCaseRow> = {}): TestCaseRow {
  return { _id: id, name: id, status, type: 'test', createdAt, file: `tests/${id}.spec.ts`, ...over } as unknown as TestCaseRow
}

const passed = new Date('2026-11-06T19:00:00Z')
const noop = () => {}
const allTests = new Set<string>()

// Oldest first: the pick takes them in this order.
const passedBefore = testCase('filter-by-date', 'scripted', '2026-11-01')
const neverPassed = testCase('sort-results', 'scripted', '2026-11-02')
const unwrittenA = testCase('add-a-member', 'planned', '2026-11-03')
const unwrittenB = testCase('rename-a-team', 'planned', '2026-11-04')
const signIn = testCase('login-as-workspace-admin', 'scripted', '2026-10-30', { type: 'fixture' })

const failing = [
  { testCaseId: passedBefore._id, lastPassedAt: passed },
  { testCaseId: neverPassed._id },
  { testCaseId: signIn._id, lastPassedAt: passed },
]

/** What the generator ends up writing for a list and a limit: its list
 * plus the plan's other unwritten tests, then its real cap. */
function generatorWrites(list: TestCaseRow[], limit: number, rest: TestCaseRow[], alsoNeeded: string[] = []): TestCaseRow[] {
  const listed = new Set(list.map(tc => tc._id))
  return capTestsKeepingDependencies([...list, ...rest.filter(tc => !listed.has(tc._id))], limit, noop, alsoNeeded)
}

describe('a Resume pass with one test to retry and one to write', () => {
  const candidates = [passedBefore, neverPassed, unwrittenA, unwrittenB]
  const pass = planResumePass(candidates, failing, { maxTestCases: 2, scope: allTests, runsTests: true })

  it('picks the two oldest, retries the one that passed before, and writes the other', () => {
    expect(pass.picked.map(tc => tc.name)).toEqual(['filter-by-date', 'sort-results'])
    expect(pass.toRetry.map(tc => tc.name)).toEqual(['filter-by-date'])
    expect(pass.toWrite.map(tc => tc.name)).toEqual(['sort-results'])
  })

  it('stays within the limit once the generator adds the plan\'s other unwritten tests', () => {
    expect(pass.generationAllowance).toBe(1)
    const written = generatorWrites(pass.toWrite, pass.generationAllowance, [unwrittenA, unwrittenB])
    expect(written.map(tc => tc.name)).toEqual(['sort-results'])
    expect(written.length + pass.toRetry.length).toBe(2)
  })

  it('would run three tests if the generator were given the whole limit', () => {
    // The overflow the allowance prevents.
    const written = generatorWrites(pass.toWrite, 2, [unwrittenA, unwrittenB])
    expect(written.length + pass.toRetry.length).toBe(3)
  })

  it("puts the retried test's saved script in the folder, and nothing for the one being written", async () => {
    const script = { _id: 'sc-1', testCaseId: passedBefore._id, name: passedBefore.name, scriptCode: 'x' } as unknown as ITestScript
    const loadScripts = vi.fn(async () => [script])
    const writeFiles = vi.fn(async (scripts: ITestScript[]) => ({ byName: new Map(scripts.map(s => [s.name, String(s._id)])), byKey: new Map(scripts.map(s => [`tests/${s.name}.spec.ts|${s.name}`, String(s._id)])) }))
    const retries = await writeResumeRetries(pass.toRetry, loadScripts, writeFiles)
    expect(loadScripts).toHaveBeenCalledWith(['filter-by-date'])
    expect(writeFiles).toHaveBeenCalledWith([script], new Map([['filter-by-date', 'tests/filter-by-date.spec.ts']]))
    expect([...retries.scriptIdByName]).toEqual([['filter-by-date', 'sc-1']])
    expect(retries.scriptCount).toBe(1)
    expect(retries.testsToCheck.map(tc => tc.name)).toEqual(['filter-by-date'])
  })
})

describe('a retried test that requires a state (ADR 0041)', () => {
  it('also puts the saved prerequisite tests it needs in the folder, and counts them', async () => {
    const pass = planResumePass([passedBefore, neverPassed], failing, { maxTestCases: 2, scope: allTests, runsTests: true })
    const script = { _id: 'sc-1', testCaseId: passedBefore._id, name: passedBefore.name, scriptCode: 'x' } as unknown as ITestScript
    const writeFiles = vi.fn(async (scripts: ITestScript[]) => ({ byName: new Map(scripts.map(s => [s.name, String(s._id)])), byKey: new Map(scripts.map(s => [`tests/${s.name}.spec.ts|${s.name}`, String(s._id)])) }))
    const writePrerequisites = vi.fn(async () => ({ byName: new Map([['Make the employee active', 'sc-prereq']]), byKey: new Map([['tests/make-the-employee-active.spec.ts|Make the employee active', 'sc-prereq']]) }))
    const retries = await writeResumeRetries(pass.toRetry, async () => [script], writeFiles, writePrerequisites)
    expect(writePrerequisites).toHaveBeenCalledWith([passedBefore._id])
    expect(retries.scriptIdByName.get('Make the employee active')).toBe('sc-prereq')
    // The prerequisite's result key comes back beside the retried test's.
    expect(retries.scriptIdByKey.get('tests/make-the-employee-active.spec.ts|Make the employee active')).toBe('sc-prereq')
    expect(retries.scriptIdByKey.size).toBe(2)
    expect(retries.scriptCount).toBe(2)
  })
})

describe('a Resume pass whose retries fill the limit', () => {
  it('leaves the generator nothing to write', () => {
    const pass = planResumePass([passedBefore, neverPassed], failing, { maxTestCases: 1, scope: allTests, runsTests: true })
    expect(pass.toRetry.map(tc => tc.name)).toEqual(['filter-by-date'])
    expect(pass.generationAllowance).toBe(0)
    expect(pass.toWrite).toEqual([])
  })
})

describe('a retried sign-in step', () => {
  const pass = planResumePass([signIn, neverPassed], failing, { maxTestCases: 1, scope: allTests, runsTests: true })

  it('takes no slot from the generator, as in its own cap', () => {
    expect(pass.toRetry.map(tc => tc.name)).toEqual(['login-as-workspace-admin'])
    expect(pass.generationAllowance).toBe(1)
  })

  it('needs no file written, and still counts as a test to run when its file is in the folder', async () => {
    const script = { _id: 'sc-signin', testCaseId: signIn._id, name: 'Login as Workspace Admin', scriptCode: 'x' } as unknown as ITestScript
    const loadScripts = vi.fn(async () => [script])
    const writeFiles = vi.fn(async (scripts: ITestScript[]) => ({ byName: new Map(scripts.map(s => [s.name, String(s._id)])), byKey: new Map(scripts.map(s => [`tests/${s.name}.spec.ts|${s.name}`, String(s._id)])) }))
    const retries = await writeResumeRetries(pass.toRetry, loadScripts, writeFiles, undefined, new Set([signIn._id]))
    expect(writeFiles).toHaveBeenCalledWith([], new Map())
    expect(retries.scriptCount).toBe(1)
    expect(retries.toRun).toEqual([signIn._id])
    expect(retries.testsToCheck).toEqual([])
    // Its script is read for its name, which its result carries.
    expect(retries.testCaseIdByName.get('Login as Workspace Admin')).toBe(signIn._id)
  })
})

describe('a Resume pass that does not run tests', () => {
  const pass = planResumePass([passedBefore, neverPassed, unwrittenA], failing, { maxTestCases: 2, scope: allTests, runsTests: false })

  it('leaves out the test it would retry, so it holds no slot', () => {
    expect(pass.leftOut.map(tc => tc.name)).toEqual(['filter-by-date'])
    expect(pass.picked.map(tc => tc.name)).toEqual(['sort-results', 'add-a-member'])
    expect(pass.toRetry).toEqual([])
    expect(pass.generationAllowance).toBe(2)
  })
})

describe('retriesThatFailed', () => {
  const retried = [testCase('a', 'scripted', '2026-11-01'), testCase('b', 'scripted', '2026-11-01'), testCase('c', 'scripted', '2026-11-01'), testCase('d', 'scripted', '2026-11-01')]
  const byOwnName = new Map(retried.map(tc => [tc.name, tc._id]))

  it('counts only a failure, not a skip or a test that did not run', () => {
    const results = [
      { name: 'a', status: 'failed' },
      { name: 'b', status: 'passed' },
      { name: 'c', status: 'skipped' },
    ]
    expect(retriesThatFailed(retried, results, byOwnName).map(tc => tc.name)).toEqual(['a'])
  })

  it('reads the last result when a test ran more than once', () => {
    const results = [{ name: 'a', status: 'failed' }, { name: 'a', status: 'passed' }]
    expect(retriesThatFailed(retried, results, byOwnName)).toEqual([])
  })

  it("finds a renamed test's failure under its script's name", async () => {
    // Renamed after its script was written: the run reports the result
    // under the title in the script, not the test's new name.
    const renamed = testCase('Filter reports by date', 'scripted', '2026-11-01')
    const script = { _id: 'sc-1', testCaseId: renamed._id, name: 'Filter by date', scriptCode: 'x' } as unknown as ITestScript
    const retries = await writeResumeRetries([renamed], async () => [script], async () => ({ byName: new Map(), byKey: new Map() }))
    const results = [{ name: 'Filter by date', status: 'failed' }]
    expect(retriesThatFailed([renamed], results, retries.testCaseIdByName)).toEqual([renamed])
  })
})

describe('a Resume pass whose chains mix retries and writes (ADR 0041)', () => {
  // Oldest first. "Make the employee active" passed before and is retried;
  // "Create an employee" was never written. "Terminate an employee" needs
  // both, and "Search the directory" and "Update an employee" need nothing.
  const retriedPrereq = testCase('make-the-employee-active', 'scripted', '2026-11-01', { stateId: 'employee:active' })
  const unwrittenPrereq = testCase('create-an-employee', 'planned', '2026-11-02', { stateId: 'employee:exists' })
  const terminate = testCase('terminate-an-employee', 'planned', '2026-11-03', { dependencies: ['make-the-employee-active', 'create-an-employee'] })
  const search = testCase('search-the-directory', 'planned', '2026-11-04')
  const update = testCase('update-an-employee', 'planned', '2026-11-05')
  const chainFailing = [{ testCaseId: retriedPrereq._id, lastPassedAt: passed }]
  const pass = planResumePass([retriedPrereq, unwrittenPrereq, terminate, search, update], chainFailing, {
    maxTestCases: 2, scope: allTests, runsTests: true,
  })

  it('counts only the tests nothing requires, and brings the whole chain', () => {
    expect(pass.picked.map(tc => tc.name)).toEqual([
      'make-the-employee-active', 'create-an-employee', 'terminate-an-employee', 'search-the-directory',
    ])
  })

  it('retries the prerequisite that passed before, without spending a slot on it', () => {
    expect(pass.toRetry.map(tc => tc.name)).toEqual(['make-the-employee-active'])
    expect(pass.generationAllowance).toBe(2)
  })

  it('writes the unwritten prerequisite and both counted tests, and defers the third', () => {
    expect(pass.toWrite.map(tc => tc.name)).toEqual(['create-an-employee', 'terminate-an-employee', 'search-the-directory'])
    expect(generatorWrites(pass.toWrite, pass.generationAllowance, [update], pass.retriedNeeds).map(tc => tc.name))
      .toEqual(['create-an-employee', 'terminate-an-employee', 'search-the-directory'])
  })

  it('gives both slots to the test that needs two retried prerequisites', () => {
    const second = testCase('create-an-employee', 'scripted', '2026-11-02', { stateId: 'employee:exists' })
    const both = planResumePass([retriedPrereq, second, terminate], [...chainFailing, { testCaseId: second._id, lastPassedAt: passed }], {
      maxTestCases: 2, scope: allTests, runsTests: true,
    })
    expect(both.toRetry.map(tc => tc.name)).toEqual(['make-the-employee-active', 'create-an-employee'])
    expect(both.toWrite.map(tc => tc.name)).toEqual(['terminate-an-employee'])
    expect(both.generationAllowance).toBe(2)
  })

  it('still writes the unwritten prerequisite of a retried test when retries take every slot', () => {
    const retriedTerminate = testCase('terminate-an-employee', 'scripted', '2026-11-03', { dependencies: ['create-an-employee'] })
    const full = planResumePass([unwrittenPrereq, retriedTerminate, search], [{ testCaseId: retriedTerminate._id, lastPassedAt: passed }], {
      maxTestCases: 1, scope: allTests, runsTests: true,
    })
    expect(full.toRetry.map(tc => tc.name)).toEqual(['terminate-an-employee'])
    expect(full.generationAllowance).toBe(0)
    expect(generatorWrites(full.toWrite, full.generationAllowance, [search], full.retriedNeeds).map(tc => tc.name))
      .toEqual(['create-an-employee'])
  })
})

describe('the run step after a Resume that picked a batch', () => {
  // "add-a-member" needs the admin's sign-in step. Each case builds what
  // the run step has from the same steps the orchestrator takes, then asks
  // `decideRunStep` whether to start the final run.
  const member = testCase('add-a-member', 'planned', '2026-11-03', { dependencies: [signIn._id] })
  const plan = [signIn, neverPassed, member]
  const rowOf = (id: string) => plan.find(tc => tc._id === id)
  const decide = (input: { scriptCount: number; withScript: string[]; targeted: Set<string> | undefined; askedFor?: Set<string> }) =>
    decideRunStep({ rowOf, askedFor: new Set(), runsTests: true, ...input })
  const aimedAt = resumeTargets
  const saved = (id: string, healthStatus: string) => ({ testCaseId: id, healthStatus } as unknown as ITestScript)

  it('exits when the reload brings back only a sign-in step', () => {
    const pass = planResumePass([member], [], { maxTestCases: 1, scope: allTests, runsTests: true })
    expect(pass.toWrite.map(tc => tc.name)).toEqual(['add-a-member'])
    // The generator wrote nothing, so the reload reads the whole plan. The
    // batch's test has no script; the sign-in step and an older test do.
    const reloaded = selectResumeExecuteScripts([saved(signIn._id, 'failing'), saved(neverPassed._id, 'failing')], plan)
    const withScript = reloaded.scripts.map(s => s.testCaseId)
    expect(withScript).toEqual([signIn._id, neverPassed._id])
    expect(decide({ scriptCount: withScript.length, withScript, targeted: aimedAt(pass) }))
      .toEqual({ run: false, reason: 'no-test-ready' })
  })

  it('exits when the generator wrote only the sign-in step', () => {
    const pass = planResumePass([signIn, member], [], { maxTestCases: 1, scope: allTests, runsTests: true })
    // The step comes first in the chain; the test after it failed.
    const written = [signIn._id]
    expect(decide({ scriptCount: written.length, withScript: written, targeted: aimedAt(pass) }))
      .toEqual({ run: false, reason: 'no-test-ready' })
  })

  it('exits when the only script is a retried sign-in step', async () => {
    const pass = planResumePass([signIn, neverPassed], failing, { maxTestCases: 1, scope: allTests, runsTests: true })
    expect(pass.toRetry.map(tc => tc.name)).toEqual(['login-as-workspace-admin'])
    const script = { _id: 'sc-signin', testCaseId: signIn._id, name: 'Login as Workspace Admin', scriptCode: 'x' } as unknown as ITestScript
    // The setup writer put the step's saved file in the folder.
    const retries = await writeResumeRetries(pass.toRetry, async () => [script], async () => ({ byName: new Map(), byKey: new Map() }), undefined, new Set([signIn._id]))
    expect(retries.scriptCount).toBe(1)
    // The generator failed to write "sort-results".
    expect(decide({ scriptCount: retries.scriptCount, withScript: retries.toRun, targeted: aimedAt(pass) }))
      .toEqual({ run: false, reason: 'no-test-ready' })
  })

  it('exits when the only test written is one the generator added from outside the batch', () => {
    const pass = planResumePass([member, unwrittenB], [], { maxTestCases: 1, scope: allTests, runsTests: true })
    expect(pass.picked.map(tc => tc.name)).toEqual(['add-a-member'])
    // The generator added "rename-a-team" to its list and wrote only that.
    const written = [unwrittenB._id]
    expect(decide({ scriptCount: written.length, withScript: written, targeted: aimedAt(pass) }))
      .toEqual({ run: false, reason: 'no-test-ready' })
  })

  describe('a retried data setup step', () => {
    const dataStep = testCase('make-a-team', 'scripted', '2026-10-31', { type: 'fixture', stateId: 'team:exists' })
    const retryPass = () => planResumePass([dataStep], [{ testCaseId: dataStep._id, lastPassedAt: passed }], { maxTestCases: 1, scope: allTests, runsTests: true })
    const rows = (id: string) => (id === dataStep._id ? dataStep : undefined)

    it('exits when the setup writer found no saved file for it', async () => {
      const pass = retryPass()
      expect(pass.toRetry.map(tc => tc.name)).toEqual(['make-a-team'])
      const retries = await writeResumeRetries(pass.toRetry, async () => [], async () => ({ byName: new Map(), byKey: new Map() }), undefined, new Set())
      expect(retries.scriptCount).toBe(0)
      expect(decideRunStep({ scriptCount: retries.scriptCount, withScript: retries.toRun, targeted: aimedAt(pass), rowOf: rows, askedFor: new Set(), runsTests: true }))
        .toEqual({ run: false, reason: 'no-test-ready' })
    })

    it('runs when its file is in the folder, as it makes data other tests need', async () => {
      const pass = retryPass()
      const script = { _id: 'sc-team', testCaseId: dataStep._id, name: 'make-a-team', scriptCode: 'x' } as unknown as ITestScript
      const retries = await writeResumeRetries(pass.toRetry, async () => [script], async () => ({ byName: new Map(), byKey: new Map() }), undefined, new Set([dataStep._id]))
      expect(decideRunStep({ scriptCount: retries.scriptCount, withScript: retries.toRun, targeted: aimedAt(pass), rowOf: rows, askedFor: new Set(), runsTests: true }))
        .toEqual({ run: true })
    })
  })

  it('runs when the generator wrote the test and its sign-in step', () => {
    const pass = planResumePass([signIn, member], [], { maxTestCases: 1, scope: allTests, runsTests: true })
    const written = [signIn._id, member._id]
    expect(decide({ scriptCount: written.length, withScript: written, targeted: aimedAt(pass) })).toEqual({ run: true })
  })

  it('runs a sign-in step that Run and Fix asked for by name', () => {
    const scope = new Set([signIn._id])
    const pass = planResumePass([signIn], [], { maxTestCases: 1, scope, runsTests: true })
    expect(decide({ scriptCount: 1, withScript: [signIn._id], targeted: aimedAt(pass), askedFor: scope })).toEqual({ run: true })
  })

  it('runs the saved scripts of a Resume that skipped writing tests, which picks no batch', () => {
    expect(decide({ scriptCount: 1, withScript: [signIn._id], targeted: undefined })).toEqual({ run: true })
  })

  it('says no test was ready when every test in the batch failed to write', () => {
    const pass = planResumePass([member], [], { maxTestCases: 1, scope: allTests, runsTests: true })
    expect(decide({ scriptCount: 0, withScript: [], targeted: aimedAt(pass) }))
      .toEqual({ run: false, reason: 'no-test-ready' })
  })

  it('runs the saved scripts of a Resume whose batch is empty, as it tried to write nothing', () => {
    // Every test is written and none is failing, so nothing is picked. The
    // reload brings back a scripted test that never ran here.
    const pass = planResumePass([testCase('never-ran', 'scripted', '2026-11-01')], [], { maxTestCases: 1, scope: allTests, runsTests: true })
    expect(pass.picked).toEqual([])
    expect(aimedAt(pass)).toBeUndefined()
    expect(decide({ scriptCount: 1, withScript: ['never-ran'], targeted: aimedAt(pass) })).toEqual({ run: true })
  })

  it('exits with no scripts when there are none', () => {
    expect(decide({ scriptCount: 0, withScript: [], targeted: undefined })).toEqual({ run: false, reason: 'no-scripts' })
  })
})
