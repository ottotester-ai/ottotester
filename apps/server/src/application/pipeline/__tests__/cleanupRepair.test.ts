/**
 * The two rules of a cleanup repair, and the health update that carries
 * the second: which passed test needs one (`needsCleanupRepair`), one
 * pass's outcome for a test (`RunCleanups.outcomeIn`), and what the saved
 * script's `cleanupStatus` becomes after a run
 * (`RunCleanups.savedScriptCleanupStatus`), written by
 * `updateScriptHealthStatus` with each result's health.
 *
 * The repository is mocked: the update is checked as the object handed to
 * Mongoose, which turns `$set` and `$unset` into the write as given. The
 * last part checks the run's wiring by source, as the other wiring tests
 * do: driving a whole run needs a browser and an app.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const hoisted = vi.hoisted(() => ({
  applyHealthUpdateById: vi.fn(async (_id: string, _update: Record<string, unknown>) => {}),
  applyHealthUpdateByTestCaseId: vi.fn(async (_id: string, _update: Record<string, unknown>) => {}),
}))
vi.mock('@server/domain/testCases/index.js', () => ({ testCaseRepo: { findByIds: vi.fn(async () => []) } }))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findByIds: vi.fn(async () => []),
  applyHealthUpdateById: hoisted.applyHealthUpdateById,
  applyHealthUpdateByTestCaseId: hoisted.applyHealthUpdateByTestCaseId,
}))

const { RunCleanups, needsCleanupRepair } = await import('../cleanupEvidence.js')
const { selectResumeExecuteScripts } = await import('../resumeBatch.js')
const { updateScriptHealthStatus, combinedCleanupStatus, combinedHealth } = await import('../healthUpdater.js')
const { resultKeyOf } = await import('@server/infrastructure/playwright/resultKey.js')
const { cleanupPassKeyFromEnv, passCleanupFromEvidence } = await import('@server/infrastructure/playwright/cleanupOutcome.js')
const { RUN_PASS_ENV } = await import('@server/application/fixtures/runtime.js')
const { testKeyOf } = await import('../resultParser.js')
type TestResult = import('@server/types/index.js').TestResult

const RUN_STEP = cleanupPassKeyFromEnv({})
const CHECK = cleanupPassKeyFromEnv({ [RUN_PASS_ENV]: 'heal-1' })
const ADD = 'Add a new employee'
const SEARCH = 'Search the employee list'

/** The spec file a test runs from, absolute, as its result names it. */
const fileOf = (name: string) => path.resolve('/run/tests', `${name.replace(/\W+/g, '-')}.spec.ts`)
/** A test's one identity: its spec file and title. */
const keyOf = (name: string, file = fileOf(name)) => testKeyOf('/run', { file, testName: name })
const result = (name: string, extra: Partial<TestResult> = {}): TestResult =>
  ({ id: name, runId: 'run-1', category: 'crud', name, status: 'passed', steps: [], duration: 1, file: fileOf(name), ...extra })
/** The cleanup a result carries as it arrives, from one evidence record. */
const live = (fields: Record<string, string>) =>
  passCleanupFromEvidence(JSON.stringify({ testId: 't', title: 'x', records: [fields] }))

beforeEach(() => {
  hoisted.applyHealthUpdateById.mockClear()
  hoisted.applyHealthUpdateByTestCaseId.mockClear()
})

describe('which test needs a cleanup repair', () => {
  it('is a passed test the run expected to clean up whose cleanup ended "not confirmed"', () => {
    expect(needsCleanupRepair({ status: 'passed', cleanup: { expected: true, outcome: 'not-confirmed' } })).toBe(true)
  })

  it('is never a failed test, a confirmed cleanup, a test with no cleanup, or one the run didn\'t expect to clean up', () => {
    expect(needsCleanupRepair({ status: 'failed', cleanup: { expected: true, outcome: 'not-confirmed' } })).toBe(false)
    expect(needsCleanupRepair({ status: 'passed', cleanup: { expected: true, outcome: 'cleaned-up' } })).toBe(false)
    expect(needsCleanupRepair({ status: 'passed', cleanup: { expected: true, outcome: 'already-gone' } })).toBe(false)
    expect(needsCleanupRepair({ status: 'passed', cleanup: { expected: true } })).toBe(false)
    expect(needsCleanupRepair({ status: 'passed' })).toBe(false)
    expect(needsCleanupRepair({ status: 'passed', cleanup: { expected: false, outcome: 'not-confirmed' } })).toBe(false)
  })
})

describe('one pass\'s outcome for a test', () => {
  it('is that pass\'s own, never another pass\'s', () => {
    const cleanups = new RunCleanups(new Set([ADD]))
    cleanups.arrived(RUN_STEP, result(ADD, { cleanup: live({ record: 'Casey-1', outcome: 'not-confirmed', reason: 'not-found' }) }))
    cleanups.arrived(CHECK, result(ADD, { cleanup: live({ record: 'Casey-2', outcome: 'cleaned-up' }) }))
    expect(cleanups.outcomeIn(keyOf(ADD), RUN_STEP)).toBe('not-confirmed')
    expect(cleanups.outcomeIn(keyOf(ADD), CHECK)).toBe('cleaned-up')
  })

  it('is undefined for a pass that left nothing for the test', () => {
    const cleanups = new RunCleanups(new Set([ADD]))
    cleanups.arrived(RUN_STEP, result(ADD))
    expect(cleanups.outcomeIn(keyOf(ADD), RUN_STEP)).toBeUndefined()
    expect(cleanups.outcomeIn(keyOf(ADD), CHECK)).toBeUndefined()
  })

  it('is kept by spec file and title, so two tests that share a title, or a file, keep their own', () => {
    const cleanups = new RunCleanups(new Set([ADD, SEARCH]))
    const other = path.resolve('/run/tests/add-a-new-employee-again.spec.ts')
    cleanups.arrived(CHECK, result(ADD, { cleanup: live({ record: 'Casey-1', outcome: 'cleaned-up' }) }))
    cleanups.arrived(CHECK, result(ADD, { file: other, cleanup: live({ record: 'Casey-2', outcome: 'not-confirmed', reason: 'not-found' }) }))
    // A workflow bundle: a second test in the first one's file.
    cleanups.arrived(CHECK, result(SEARCH, { file: fileOf(ADD), cleanup: live({ record: 'Casey-3', outcome: 'already-gone' }) }))
    expect(cleanups.outcomeIn(keyOf(ADD), CHECK)).toBe('cleaned-up')
    expect(cleanups.outcomeIn(keyOf(ADD, other), CHECK)).toBe('not-confirmed')
    expect(cleanups.outcomeIn(keyOf(SEARCH, fileOf(ADD)), CHECK)).toBe('already-gone')
  })

  it('is read from the evidence files too, by the file each names', () => {
    const cleanups = new RunCleanups(new Set([ADD]))
    const results = [result(ADD)]
    cleanups.passEnded(CHECK, [
      { testId: 't1', title: ADD, file: fileOf(ADD), record: 'Casey-1', outcome: 'already-gone' },
      { testId: 't2', title: ADD, file: '/run/tests/other.spec.ts', record: 'Casey-2', outcome: 'not-confirmed', reason: 'timed-out' },
    ], results)
    expect(cleanups.outcomeIn(keyOf(ADD), CHECK)).toBe('already-gone')
    expect(cleanups.outcomeIn(keyOf(ADD, '/run/tests/other.spec.ts'), CHECK)).toBe('not-confirmed')
  })
})

describe('the outcome a row shows', () => {
  it('is the run step\'s for a repair until it is saved, then its check\'s, with every pass\'s records', () => {
    const cleanups = new RunCleanups(new Set([ADD]))
    const row = cleanups.arrived(RUN_STEP, result(ADD, { cleanup: live({ record: 'Casey-1', outcome: 'not-confirmed', reason: 'not-found' }) }))
    cleanups.showOutcomeFrom(ADD)
    cleanups.arrived(CHECK, result(ADD, { cleanup: live({ record: 'Casey-2', outcome: 'cleaned-up' }) }))
    // Held but not saved: the saved script is the run step's.
    expect(cleanups.stamp(row).cleanup).toEqual({ expected: true, outcome: 'not-confirmed', unconfirmed: [{ record: 'Casey-1', reason: 'not-found' }] })
    cleanups.showOutcomeFrom(ADD, CHECK)
    expect(cleanups.stamp(row).cleanup).toEqual({ expected: true, outcome: 'cleaned-up', unconfirmed: [{ record: 'Casey-1', reason: 'not-found' }] })
  })

  it('is the latest pass\'s for any other test', () => {
    const cleanups = new RunCleanups(new Set([ADD]))
    const row = cleanups.arrived(RUN_STEP, result(ADD, { cleanup: live({ record: 'Casey-1', outcome: 'not-confirmed', reason: 'not-found' }) }))
    cleanups.arrived(CHECK, result(ADD, { cleanup: live({ record: 'Casey-2', outcome: 'cleaned-up' }) }))
    expect(cleanups.stamp(row).cleanup?.outcome).toBe('cleaned-up')
  })
})

describe('the saved script\'s cleanupStatus after a run', () => {
  const runStep = (fields?: Record<string, string>) => {
    const cleanups = new RunCleanups(new Set([ADD]))
    cleanups.arrived(RUN_STEP, result(ADD, fields ? { cleanup: live(fields) } : {}))
    return cleanups
  }

  it('comes from the run step\'s own pass: not confirmed, or confirmed by "cleaned up" or "already gone"', () => {
    expect(runStep({ record: 'Casey-1', outcome: 'not-confirmed', reason: 'not-found' }).savedScriptCleanupStatus(result(ADD), RUN_STEP, false)).toBe('not-confirmed')
    expect(runStep({ record: 'Casey-1', outcome: 'cleaned-up' }).savedScriptCleanupStatus(result(ADD), RUN_STEP, false)).toBe('confirmed')
    expect(runStep({ record: 'Casey-1', outcome: 'already-gone' }).savedScriptCleanupStatus(result(ADD), RUN_STEP, false)).toBe('confirmed')
  })

  it('is left as it was when the run step left no outcome', () => {
    expect(runStep().savedScriptCleanupStatus(result(ADD), RUN_STEP, false)).toBeUndefined()
  })

  it('is cleared for a test the run didn\'t expect to clean up', () => {
    expect(runStep().savedScriptCleanupStatus(result('Search the employee list'), RUN_STEP, false)).toBe('unset')
  })

  it('is left as it was for such a test when the list of tests that clean up couldn\'t be read in full', () => {
    const cleanups = new RunCleanups(new Set([ADD]), [], false)
    expect(cleanups.savedScriptCleanupStatus(result('Search the employee list'), RUN_STEP, false)).toBeUndefined()
  })

  it('reads the result\'s own spec file, so a test sharing its title doesn\'t lend its outcome', () => {
    const cleanups = runStep({ record: 'Casey-1', outcome: 'cleaned-up' })
    expect(cleanups.savedScriptCleanupStatus(result(ADD, { file: path.resolve('/run/tests/other.spec.ts') }), RUN_STEP, false)).toBeUndefined()
  })

  it('is confirmed when the test\'s cleanup repair was saved', () => {
    const cleanups = runStep({ record: 'Casey-1', outcome: 'not-confirmed', reason: 'not-found' })
    cleanups.arrived(CHECK, result(ADD, { cleanup: live({ record: 'Casey-2', outcome: 'cleaned-up' }) }))
    expect(cleanups.savedScriptCleanupStatus(result(ADD), RUN_STEP, true)).toBe('confirmed')
  })

  it('stays not confirmed after a repair that wasn\'t saved, even one whose check confirmed', () => {
    const cleanups = runStep({ record: 'Casey-1', outcome: 'not-confirmed', reason: 'not-found' })
    // The check confirmed, but the test failed or the write didn't happen.
    cleanups.arrived(CHECK, result(ADD, { status: 'failed', cleanup: live({ record: 'Casey-2', outcome: 'cleaned-up' }) }))
    expect(cleanups.savedScriptCleanupStatus(result(ADD), RUN_STEP, false)).toBe('not-confirmed')
  })

  it('is left cleared after another fix was saved, since the run step ran the old code', () => {
    // Saving the fix cleared the stored status; the next run sets it again.
    expect(runStep({ record: 'Casey-1', outcome: 'cleaned-up' }).savedScriptCleanupStatus(result(ADD), RUN_STEP, false, true)).toBeUndefined()
  })
})

describe('the health update', () => {
  const update = () => hoisted.applyHealthUpdateByTestCaseId.mock.calls[0]![1] as Record<string, Record<string, unknown>>

  it('sets cleanupStatus beside the health it writes', async () => {
    await updateScriptHealthStatus([result(ADD)], new Map(), new Map([[ADD, 'tc-1']]), () => 'confirmed')
    expect(hoisted.applyHealthUpdateByTestCaseId).toHaveBeenCalledWith('tc-1', expect.anything())
    expect(update().$set).toMatchObject({ healthStatus: 'passing', cleanupStatus: 'confirmed' })
    expect(update().$unset).toBeUndefined()
  })

  it('sets not-confirmed on a script found by its id', async () => {
    await updateScriptHealthStatus([result(ADD)], new Map([[ADD, 'sc-1']]), new Map(), () => 'not-confirmed')
    const byId = hoisted.applyHealthUpdateById.mock.calls[0]![1] as Record<string, Record<string, unknown>>
    expect(hoisted.applyHealthUpdateById.mock.calls[0]![0]).toBe('sc-1')
    expect(byId.$set!.cleanupStatus).toBe('not-confirmed')
  })

  it('clears cleanupStatus with $unset', async () => {
    await updateScriptHealthStatus([result(ADD)], new Map(), new Map([[ADD, 'tc-1']]), () => 'unset')
    expect(update().$unset).toEqual({ cleanupStatus: 1 })
    expect(update().$set).not.toHaveProperty('cleanupStatus')
  })

  it('leaves cleanupStatus alone with no change, or when the caller passes none', async () => {
    await updateScriptHealthStatus([result(ADD)], new Map(), new Map([[ADD, 'tc-1']]), () => undefined)
    await updateScriptHealthStatus([result(ADD)], new Map(), new Map([[ADD, 'tc-1']]))
    for (const [, u] of hoisted.applyHealthUpdateByTestCaseId.mock.calls as unknown as Array<[string, Record<string, Record<string, unknown>>]>) {
      expect(u.$set).not.toHaveProperty('cleanupStatus')
      expect(u.$unset).toBeUndefined()
      expect(u.$set!.healthStatus).toBe('passing')
    }
  })

  it('writes each of two tests that share a title to its own script, by the test id in its spec\'s header', async () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-own-script-'))
    try {
      fs.mkdirSync(path.join(runDir, 'tests'))
      const a = path.join(runDir, 'tests', 'a.spec.ts')
      const b = path.join(runDir, 'tests', 'b.spec.ts')
      fs.writeFileSync(a, '// testCaseId=tc-a\n// DO NOT EDIT ABOVE THIS LINE\n')
      fs.writeFileSync(b, '// testCaseId=tc-b\n// DO NOT EDIT ABOVE THIS LINE\n')
      const statusOf = new Map([[a, 'confirmed' as const], [b, 'not-confirmed' as const]])
      // The name map holds one id for the shared title, which must not be used.
      await updateScriptHealthStatus([result(ADD, { file: a }), result(ADD, { file: b, status: 'failed' })], new Map(), new Map([[ADD, 'tc-wrong']]),
        r => statusOf.get(r.file!), runDir)
      const writes = hoisted.applyHealthUpdateByTestCaseId.mock.calls.map(([id, u]) => [id, (u as Record<string, Record<string, unknown>>).$set])
      expect(writes).toEqual([
        ['tc-a', expect.objectContaining({ healthStatus: 'passing', cleanupStatus: 'confirmed' })],
        ['tc-b', expect.objectContaining({ healthStatus: 'failing', cleanupStatus: 'not-confirmed' })],
      ])
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true })
    }
  })

  it('gives a bundle\'s one script the status of all its tests together, not whichever is written last', async () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'health-bundle-'))
    try {
      fs.mkdirSync(path.join(runDir, 'tests'))
      const bundle = path.join(runDir, 'tests', 'employee-workflow.spec.ts')
      fs.writeFileSync(bundle, '// testCaseId=tc-bundle\n// DO NOT EDIT ABOVE THIS LINE\n')
      const statusOf = new Map([[ADD, 'not-confirmed' as const], [SEARCH, 'confirmed' as const]])
      await updateScriptHealthStatus([result(ADD, { file: bundle }), result(SEARCH, { file: bundle })], new Map(), new Map([[ADD, 'tc-bundle'], [SEARCH, 'tc-bundle']]),
        r => statusOf.get(r.name as typeof ADD), runDir)
      const statuses = hoisted.applyHealthUpdateByTestCaseId.mock.calls.map(([id, u]) => [id, (u as Record<string, Record<string, unknown>>).$set!.cleanupStatus])
      // One write for the script, from both of its results together.
      expect(statuses).toEqual([['tc-bundle', 'not-confirmed']])
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true })
    }
  })

  it('combines a script\'s changes: not confirmed over confirmed, over leaving it, over clearing it', () => {
    expect(combinedCleanupStatus(['confirmed', 'not-confirmed', 'unset'])).toBe('not-confirmed')
    expect(combinedCleanupStatus(['unset', 'confirmed', undefined])).toBe('confirmed')
    expect(combinedCleanupStatus(['unset', undefined])).toBeUndefined()
    expect(combinedCleanupStatus(['unset', 'unset'])).toBe('unset')
    expect(combinedCleanupStatus([])).toBeUndefined()
  })

  it('makes a script passing only when every result written to it passed', () => {
    expect(combinedHealth(['passed', 'passed'])).toBe('passing')
    expect(combinedHealth(['passed', 'failed'])).toBe('failing')
    expect(combinedHealth(['passed', 'skipped'])).toBe('failing')
    expect(combinedHealth([])).toBe('failing')
  })

  it("writes each file's test to its own script, never to another file's test with the same title", async () => {
    const first = 'tests/greet.spec.ts'
    const second = 'tests/says-hello.spec.ts'
    const byKey = new Map([[resultKeyOf(first, 'says hello'), 'sc-first'], [resultKeyOf(second, 'says hello'), 'sc-second']])
    await updateScriptHealthStatus([
      result('says hello', { file: path.resolve('/run', first), status: 'failed' }),
      result('says hello', { file: path.resolve('/run', second) }),
    ], new Map([['says hello', 'sc-wrong']]), new Map(), undefined, '/run', byKey)
    const writes = hoisted.applyHealthUpdateById.mock.calls.map(([id, u]) => [id, (u as Record<string, Record<string, unknown>>).$set!.healthStatus])
    expect(writes.sort()).toEqual([['sc-first', 'failing'], ['sc-second', 'passing']])
  })

  it('still skips a data row\'s result, which no name map holds, and falls back to the name maps for a spec with no header', async () => {
    await updateScriptHealthStatus([result(`${ADD} [row 2]`), result(SEARCH, { file: '/run/tests/no-header.spec.ts' })], new Map([[SEARCH, 'sc-1']]), new Map(), undefined, '/run')
    expect(hoisted.applyHealthUpdateByTestCaseId).not.toHaveBeenCalled()
    expect(hoisted.applyHealthUpdateById.mock.calls.map(c => c[0])).toEqual(['sc-1'])
  })

  it('keeps not-confirmed after a repair that wasn\'t saved, from the run\'s own record', async () => {
    const cleanups = new RunCleanups(new Set([ADD]))
    cleanups.arrived(RUN_STEP, result(ADD, { cleanup: live({ record: 'Casey-1', outcome: 'not-confirmed', reason: 'not-found' }) }))
    const checked = cleanups.arrived(CHECK, result(ADD, { cleanup: live({ record: 'Casey-2', outcome: 'cleaned-up' }) }))
    const saved = new Set<string>()
    await updateScriptHealthStatus([checked], new Map(), new Map([[ADD, 'tc-1']]),
      r => cleanups.savedScriptCleanupStatus(r, RUN_STEP, saved.has(r.file!)))
    expect(update().$set!.cleanupStatus).toBe('not-confirmed')
  })
})

// AC5: a repair that saved keeps the earlier passes' records on that
// run's row, and the next run, which runs the repaired script, shows no
// warning and isn't picked again for its cleanup.
describe('after a repair that saved', () => {
  it('the run\'s row keeps the records the run step left, and the script is confirmed', () => {
    const cleanups = new RunCleanups(new Set([ADD]))
    const runStepResult = cleanups.arrived(RUN_STEP, result(ADD, { cleanup: live({ record: 'Casey-1', outcome: 'not-confirmed', reason: 'not-found' }) }))
    cleanups.arrived(CHECK, result(ADD, { cleanup: live({ record: 'Casey-2', outcome: 'cleaned-up' }) }))
    const row = cleanups.stamp(runStepResult)
    expect(row.status).toBe('passed')
    expect(row.cleanup?.unconfirmed).toEqual([{ record: 'Casey-1', reason: 'not-found' }])
    expect(cleanups.savedScriptCleanupStatus(row, RUN_STEP, true)).toBe('confirmed')
  })

  it('the next run shows no warning for the test and doesn\'t pick it for its cleanup', () => {
    const next = new RunCleanups(new Set([ADD]))
    const row = next.arrived(RUN_STEP, result(ADD, { cleanup: live({ record: 'Casey-3', outcome: 'cleaned-up' }) }))
    expect(row.cleanup).toEqual({ expected: true, outcome: 'cleaned-up' })
    expect(needsCleanupRepair(row)).toBe(false)
    expect(next.savedScriptCleanupStatus(row, RUN_STEP, false)).toBe('confirmed')
    const script = { healthStatus: 'passing' as const, testCaseId: 'tc-1', cleanupStatus: 'confirmed' as const }
    expect(selectResumeExecuteScripts([script], [], new Set(), true).scripts).toEqual([])
  })
})

describe('the run\'s wiring', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('../orchestrator.ts', import.meta.url)), 'utf8')

  it('starts the heal step for a passed test that needs a cleanup repair, with healing on', () => {
    expect(source).toContain('const initialCleanupRepairCount = progress.results.filter(needsCleanupRepair).length')
    expect(source).toContain('const hasHealingWork = runHeals && (initialFailedCount > 0 || initialCleanupRepairCount > 0)')
  })

  it('writes each script\'s cleanupStatus with its health, from the run step and the saved repairs', () => {
    expect(source).toContain('savedCleanupRepairs = new Set(healResult.savedCleanupRepairs)')
    expect(source).toContain('const key = testKeyOf(runDir, result)')
    expect(source).toContain('return runCleanups.savedScriptCleanupStatus(result, runStepPassKey, savedCleanupRepairs.has(key), savedFixes.has(key))')
    expect(source).toContain('savedFixes = new Set(healResult.savedFixes)')
  })

  // Driving a whole run needs a browser and an app, so the heal-only
  // resume is followed hop by hop, in order: its loader finds the script,
  // the run step runs it (a requested heal implies a run), and the heal
  // step starts for its cleanup.
  it('a heal-only resume loads, runs and then repairs a passed test whose cleanup did not confirm', () => {
    const load = source.indexOf('// Heal-only resume')
    const run = source.indexOf("const shouldExecute = !isAiMode || requestedPhases.includes('execute') || requestedPhases.includes('heal')")
    const heal = source.indexOf('const hasHealingWork = runHeals && (initialFailedCount > 0 || initialCleanupRepairCount > 0)')
    expect(load).toBeGreaterThan(0)
    // A passed test is loaded for its cleanup only when the run heals.
    expect(source.slice(load, load + 700)).toContain('cleanupNotConfirmed: runHeals,')
    // Through the shared selector and scope, so a heal on one test runs and
    // heals that test alone.
    expect(source.slice(load, load + 900)).toContain('selectResumeExecuteScripts(loaded, [], new Set(request.resumeTestCaseIds ?? []), runHeals)')
    expect(run).toBeGreaterThan(load)
    expect(heal).toBeGreaterThan(run)
    // The heal step is not gated on a requested execute: a heal-only
    // request reaches it.
    expect(source).toContain("const runHeals = (!isAiMode || requestedPhases.includes('heal')) && healingTurnedOn(request)")
  })

  it('an execute resume picks a passed test for its cleanup only when the run heals', () => {
    const at = source.indexOf('const { scripts, considered, skipped } = selectResumeExecuteScripts(')
    expect(at).toBeGreaterThan(0)
    expect(source.slice(at, at + 260)).toContain('runHeals,')
  })
})
