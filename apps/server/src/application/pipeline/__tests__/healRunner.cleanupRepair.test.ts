/**
 * The heal loop's cleanup repairs: a test that passed in the run step but
 * whose cleanup ended "not confirmed" goes to the healer as a cleanup
 * repair, and its fix is saved only when the check's own pass passed the
 * test and confirmed its cleanup, and `checkpoint()` says the script was
 * written. A test in a repair stays one on every attempt, even after an
 * attempt's edit makes it fail.
 *
 * A repair never changes the test's own result: the run keeps the run
 * step's. Repairs get their own narrowed check, before any full check, so
 * no other test runs again for them and a full check never holds one. A
 * repair that isn't saved is put back in the run folder, checked here by
 * the file's contents. A test is known by its spec file and title, and a
 * file gets one edit per attempt, since a heal is saved as its whole file.
 *
 * Drives the REAL `runHealLoop` with a real `RunCleanups` and the real
 * put-back, and the healer's model call, the result parser, Playwright and
 * the repositories mocked, as `healRunner.checkPass.test.ts` and
 * `healRunner.setupSteps.test.ts` do.
 */
import { noRunUser } from '../../../infrastructure/playwright/__tests__/_runUser.js'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { TestResult } from '@server/types/index.js'

const hoisted = vi.hoisted(() => {
  // The attempt cap is read once, when the heal loop loads.
  process.env.MAX_HEAL_ATTEMPTS = '2'
  return {
    runMcpHealer: vi.fn(),
    parseFailuresFromResultsJson: vi.fn(),
    resolveTestCaseId: vi.fn(),
    runPlaywright: vi.fn(),
    recordFailedHealAttempt: vi.fn(async () => {}),
  }
})

vi.mock('@server/application/agents/healer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/application/agents/healer.js')>()),
  runMcpHealer: hoisted.runMcpHealer,
}))
vi.mock('../resultParser.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../resultParser.js')>()),
  parseFailuresFromResultsJson: hoisted.parseFailuresFromResultsJson,
  resolveTestCaseId: hoisted.resolveTestCaseId,
}))
vi.mock('@server/infrastructure/playwright/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/playwright/index.js')>()),
  runPlaywright: hoisted.runPlaywright,
  loadFailureGrounding: vi.fn(() => ({})),
}))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  recordFailedHealAttempt: hoisted.recordFailedHealAttempt,
}))
vi.mock('@server/domain/testCases/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/domain/testCases/index.js')>()),
  testCaseRepo: { findPlanFieldsById: vi.fn(async () => null) },
}))

const { runHealLoop, CLEANUP_REPAIR_ERROR } = await import('../healRunner.js')
const { RunCleanups } = await import('../cleanupEvidence.js')
const { testKeyOf } = await import('../resultParser.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')
const { TestCase } = await import('@server/db/models/index.js')
const { cleanupPassKeyFromEnv, passCleanupFromEvidence } = await import('@server/infrastructure/playwright/cleanupOutcome.js')
const { runOutputDir } = await import('@server/infrastructure/playwright/runFolderNames.js')

const ADD = 'Add a new employee'
const SEARCH = 'Search the employee list'
/** A spec file relative to the run folder, as a failure and an attempt name it. */
const FILE = path.join('tests', 'add.spec.ts')
const SEARCH_FILE = path.join('tests', 'search.spec.ts')
const RUN_STEP = cleanupPassKeyFromEnv({})

type Status = 'passed' | 'failed'
/** The cleanup a result carries as it arrives, from one evidence record. */
const live = (fields: Record<string, string>) =>
  passCleanupFromEvidence(JSON.stringify({ testId: 't', title: 'x', records: [fields] }))

let runDir = ''
/** The spec file's absolute path, as a result names it. */
const specOf = (file: string) => path.resolve(runDir, file)
/** A test's one identity: its spec file and title. */
const keyOf = (name: string, file = FILE) => testKeyOf(runDir, { file, testName: name })
const result = (name: string, status: Status, cleanup?: Record<string, string>, file = name === SEARCH ? SEARCH_FILE : FILE): TestResult =>
  ({ id: name, runId: 'run-1', category: 'crud', name, status, steps: [], duration: 1, file: specOf(file), ...(cleanup ? { cleanup: live(cleanup) } : {}) })

const NOT_FOUND = { record: 'Casey-1', outcome: 'not-confirmed', reason: 'not-found' }
const CLEANED = { record: 'Casey-2', outcome: 'cleaned-up' }
const STILL_NOT = { record: 'Casey-2', outcome: 'not-confirmed', reason: 'not-found' }

/** The saved script, and the healer's edit, as the run folder holds them. */
const SAVED = 'saved script'
const EDITED = 'edited script'
/** A fix the healer claims for one test. Its edit is on disk, as the
 * healer leaves a fix that compiles. */
const claimedFix = (testName: string, file = FILE) => {
  fs.mkdirSync(path.dirname(path.join(runDir, file)), { recursive: true })
  fs.writeFileSync(path.join(runDir, file), EDITED)
  return {
    testName, file, healerClaimedFix: true, preHealCode: SAVED, postHealCode: EDITED,
    originalError: CLEANUP_REPAIR_ERROR, changesDescription: 'searched the way the test does',
  }
}
/** The run folder's copy of a spec now. */
const onDisk = (file = FILE) => fs.readFileSync(path.join(runDir, file), 'utf8')

/** Each Playwright call streams the given results, in order. */
function playwrightStreams(...passes: TestResult[][]) {
  for (const pass of passes) {
    hoisted.runPlaywright.mockImplementationOnce(async (opts: { onTestComplete: (r: TestResult) => void }) => {
      for (const r of pass) opts.onTestComplete(r)
      return { exitCode: 0, signal: null, stderrTail: '' }
    })
  }
}

/** The run step's results, stamped by the run's record as the run does. */
function buildCtx(runStep: TestResult[], saved: boolean | undefined = true) {
  const cleanups = new RunCleanups(new Set([ADD, SEARCH]))
  const results = runStep.map(r => cleanups.arrived(RUN_STEP, r))
  const checkpoint = vi.fn(async (_input: Record<string, unknown>) => saved)
  const logged: string[] = []
  const ctx: Parameters<typeof runHealLoop>[0] = {
    runId: 'run-1', runDir, runUser: noRunUser, request: {} as never, browserConfig: {} as never,
    progress: { results } as never,
    scriptCount: runStep.length, configFile: 'playwright.config.ts',
    workspaceId: 'ws-1', orgId: 'org-1', variantId: 'var-1',
    tokenTracker: new TokenTracker(),
    checkpoint: { checkpoint } as never,
    replayScriptIdByName: new Map(), testNameToId: new Map(),
    isCancelled: () => false, onProgress: () => {},
    log: (_level, msg) => { logged.push(msg) },
    hintTracker: { recordFailure: vi.fn() } as never,
    cleanups,
  }
  return { ctx, checkpoint, logged }
}

const rowOf = (ctx: Parameters<typeof runHealLoop>[0], name: string, file = name === SEARCH ? SEARCH_FILE : FILE) =>
  (ctx.progress.results as TestResult[]).find(r => r.name === name && r.file === specOf(file))!

/** What the healer was sent for `name`, on each call. */
const sentFor = (name: string) =>
  hoisted.runMcpHealer.mock.calls.map(c => (c[1] as Array<Record<string, unknown>>).find(f => f.testName === name))
/** Each healer call's tests, as `file title`. */
const sentEach = () =>
  hoisted.runMcpHealer.mock.calls.map(c => (c[1] as Array<{ file: string; testName: string }>).map(f => `${f.file} ${f.testName}`))

/** What each Playwright call was asked to narrow to, or undefined for a full check. */
const narrowedTo = () => hoisted.runPlaywright.mock.calls.map(c => (c[0] as { only?: unknown }).only)
const repairCheck = (attempt: number, ...files: string[]) =>
  ({ files: files.map(f => f.replace(/\\/g, '/')), reportDir: path.join('.artifacts', 'check', `cleanup-${attempt}`) })

beforeEach(() => {
  Object.values(hoisted).forEach(m => m.mockReset())
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heal-cleanup-repair-'))
  hoisted.parseFailuresFromResultsJson.mockReturnValue([])
  hoisted.resolveTestCaseId.mockImplementation(async (name: string) => `tc-${name}`)
  vi.spyOn(TestCase, 'findById').mockImplementation((() => ({ select: () => ({ lean: async () => null }) })) as never)
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(runDir, { recursive: true, force: true })
})

describe('a cleanup repair', () => {
  it('sends a passed test whose cleanup didn\'t confirm, and saves the repair when the check\'s own pass confirms', async () => {
    hoisted.runMcpHealer.mockImplementationOnce(async () => ({ attempts: [claimedFix(ADD)] }))
    playwrightStreams([result(ADD, 'passed', CLEANED)])
    const { ctx, checkpoint } = buildCtx([result(ADD, 'passed', NOT_FOUND), result(SEARCH, 'passed')])

    const out = await runHealLoop(ctx)

    expect(sentFor(ADD)[0]).toMatchObject({
      testName: ADD, file: FILE, error: CLEANUP_REPAIR_ERROR, kind: 'cleanup',
      cleanup: { unconfirmed: [{ record: 'Casey-1', reason: 'not-found' }] },
    })
    // A passed test with no cleanup to repair is not sent.
    expect(sentFor(SEARCH)[0]).toBeUndefined()
    expect(checkpoint).toHaveBeenCalledTimes(1)
    expect(checkpoint.mock.calls[0]![0]).toMatchObject({ phase: 'healing', status: 'completed', testCaseId: `tc-${ADD}` })
    expect(out.savedCleanupRepairs).toEqual([keyOf(ADD)])
    expect(out.verifiedHeals.map(h => h.testName)).toEqual([ADD])
    // The saved repair's row shows its check's outcome, and the record the
    // run step left unconfirmed still shows.
    expect(rowOf(ctx, ADD).cleanup).toEqual({ expected: true, outcome: 'cleaned-up', unconfirmed: [{ record: 'Casey-1', reason: 'not-found' }] })
    // One attempt was enough: the loop stops once the repair held.
    expect(hoisted.runMcpHealer).toHaveBeenCalledTimes(1)
    // A saved repair stays in the run folder.
    expect(onDisk()).toBe(EDITED)
  })

  it('checks only the repaired test, with its own report folder, and leaves the other tests\' results alone', async () => {
    hoisted.runMcpHealer.mockImplementationOnce(async () => ({ attempts: [claimedFix(ADD)] }))
    playwrightStreams([result(ADD, 'passed', CLEANED)])
    const { ctx } = buildCtx([result(ADD, 'passed', NOT_FOUND), result(SEARCH, 'passed')])
    const search = rowOf(ctx, SEARCH)

    await runHealLoop(ctx)

    expect(narrowedTo()).toEqual([repairCheck(1, FILE)])
    expect(rowOf(ctx, SEARCH)).toBe(search)
    // Its failures are read from the check's own results.json.
    expect(hoisted.parseFailuresFromResultsJson).toHaveBeenCalledWith(runDir, path.join(runOutputDir(runDir), '.artifacts', 'check', 'cleanup-1', 'results.json'))
  })

  it('isn\'t saved when the check\'s own pass leaves the cleanup unconfirmed, is put back, and is tried again as a cleanup repair', async () => {
    hoisted.runMcpHealer.mockImplementation(async () => ({ attempts: [claimedFix(ADD)] }))
    playwrightStreams([result(ADD, 'passed', STILL_NOT)], [result(ADD, 'passed', STILL_NOT)])
    const { ctx, checkpoint, logged } = buildCtx([result(ADD, 'passed', NOT_FOUND)])

    const out = await runHealLoop(ctx)

    expect(hoisted.runMcpHealer).toHaveBeenCalledTimes(2)
    expect(sentFor(ADD).map(f => f?.kind)).toEqual(['cleanup', 'cleanup'])
    // Its test passed: what's left is the cleanup, not a failed test, so no
    // "not repaired" line names a step or an error for it.
    expect(logged.filter(l => l.startsWith('repair · not-repaired'))).toEqual([])
    expect(checkpoint).not.toHaveBeenCalled()
    expect(hoisted.recordFailedHealAttempt).toHaveBeenCalledTimes(2)
    expect(out.savedCleanupRepairs).toEqual([])
    expect(out.verifiedHeals).toEqual([])
    // The unsaved edit is gone from the run folder.
    expect(onDisk()).toBe(SAVED)
  })

  it('isn\'t saved when a check that passed the test noted nothing to confirm', async () => {
    hoisted.runMcpHealer.mockImplementationOnce(async () => ({ attempts: [claimedFix(ADD)] })).mockResolvedValue({ attempts: [] })
    playwrightStreams([result(ADD, 'passed')])
    const { ctx, checkpoint } = buildCtx([result(ADD, 'passed', NOT_FOUND)])

    const out = await runHealLoop(ctx)

    expect(checkpoint).not.toHaveBeenCalled()
    expect(out.savedCleanupRepairs).toEqual([])
  })

  it('stays a cleanup repair after an edit makes the test fail, and saves only on the attempt whose check passes and confirms', async () => {
    hoisted.runMcpHealer.mockImplementation(async () => ({ attempts: [claimedFix(ADD)] }))
    // Attempt 1's check confirms the cleanup but fails the test; attempt 2's passes it.
    playwrightStreams([result(ADD, 'failed', CLEANED)], [result(ADD, 'passed', { record: 'Casey-3', outcome: 'cleaned-up' })])
    // The failure is in the first check's own results.json.
    const failed = [{ testName: ADD, file: FILE, error: 'locator.click: Timeout 5000ms exceeded', failedLine: 12 }]
    hoisted.parseFailuresFromResultsJson.mockImplementation((_dir: string, file?: string) => (file?.includes('cleanup-1') ? failed : []))
    const { ctx, checkpoint } = buildCtx([result(ADD, 'passed', NOT_FOUND)])

    const out = await runHealLoop(ctx)

    const [first, second] = sentFor(ADD)
    expect(first).toMatchObject({ kind: 'cleanup', error: CLEANUP_REPAIR_ERROR })
    expect(first!.cleanup).not.toHaveProperty('testFailed')
    // The failing test is still a cleanup repair, told what broke, not an ordinary failure.
    expect(second).toMatchObject({
      kind: 'cleanup', error: 'locator.click: Timeout 5000ms exceeded', failedLine: 12,
      cleanup: { testFailed: true, unconfirmed: [{ record: 'Casey-1', reason: 'not-found' }] },
    })
    // Attempt 1 is recorded as a failed heal, not saved; attempt 2 is saved.
    expect(hoisted.recordFailedHealAttempt).toHaveBeenCalledTimes(1)
    expect(checkpoint).toHaveBeenCalledTimes(1)
    expect(out.savedCleanupRepairs).toEqual([keyOf(ADD)])
  })

  it('never changes the test\'s own result: an edit that fails every check leaves the run step\'s pass and outcome', async () => {
    hoisted.runMcpHealer.mockImplementation(async () => ({ attempts: [claimedFix(ADD)] }))
    playwrightStreams([result(ADD, 'failed', CLEANED)], [result(ADD, 'failed', CLEANED)])
    const { ctx } = buildCtx([result(ADD, 'passed', NOT_FOUND)])

    const out = await runHealLoop(ctx)

    expect(rowOf(ctx, ADD).status).toBe('passed')
    expect(rowOf(ctx, ADD).cleanup?.outcome).toBe('not-confirmed')
    expect(ctx.progress.summary).toMatchObject({ passed: 1, failed: 0 })
    expect(out.savedCleanupRepairs).toEqual([])
    expect(onDisk()).toBe(SAVED)
  })

  // The issue recount runs after every check, a repair's narrowed one
  // included. The narrowed check saves no results under its pass, so its
  // recount reads none, but it runs and doesn't fail.
  it('recounts issues after each check with its pass, the repair\'s narrowed check first', async () => {
    hoisted.parseFailuresFromResultsJson.mockImplementation((_dir: string, file?: string) =>
      (file === undefined ? [{ testName: SEARCH, file: SEARCH_FILE, error: 'boom' }] : []))
    hoisted.runMcpHealer.mockImplementationOnce(async () => ({ attempts: [{ ...claimedFix(SEARCH, SEARCH_FILE), originalError: 'boom' }, claimedFix(ADD)] }))
      .mockResolvedValue({ attempts: [] })
    playwrightStreams([result(ADD, 'passed', CLEANED)], [result(ADD, 'passed', CLEANED), result(SEARCH, 'passed')])
    const { ctx } = buildCtx([result(ADD, 'passed', NOT_FOUND), result(SEARCH, 'failed')])
    const onCheckFinished = vi.fn(async (_runPass: string) => {})

    await runHealLoop({ ...ctx, onCheckFinished })

    expect(onCheckFinished.mock.calls).toEqual([['cleanup-1'], ['heal-1']])
  })

  it('checks a repair apart from another fix, and puts it back before the full check runs', async () => {
    hoisted.parseFailuresFromResultsJson.mockImplementation((_dir: string, file?: string) =>
      (file === undefined ? [{ testName: SEARCH, file: SEARCH_FILE, error: 'boom' }] : []))
    hoisted.runMcpHealer.mockImplementationOnce(async () => ({ attempts: [{ ...claimedFix(SEARCH, SEARCH_FILE), originalError: 'boom' }, claimedFix(ADD)] }))
      .mockResolvedValue({ attempts: [] })
    // The repair's check fails it; the full check passes the healed test.
    playwrightStreams([result(ADD, 'failed', STILL_NOT)])
    let repairedDuringFullCheck = ''
    hoisted.runPlaywright.mockImplementationOnce(async (opts: { onTestComplete: (r: TestResult) => void }) => {
      repairedDuringFullCheck = onDisk()
      for (const r of [result(ADD, 'passed', STILL_NOT), result(SEARCH, 'passed')]) opts.onTestComplete(r)
      return { exitCode: 0, signal: null, stderrTail: '' }
    })
    const { ctx } = buildCtx([result(ADD, 'passed', NOT_FOUND), result(SEARCH, 'failed')])

    const out = await runHealLoop(ctx)

    expect(narrowedTo()).toEqual([repairCheck(1, FILE), undefined])
    // The full check ran the saved script, never the repair's unsaved edit.
    expect(repairedDuringFullCheck).toBe(SAVED)
    expect(rowOf(ctx, ADD).status).toBe('passed')
    expect(rowOf(ctx, SEARCH).status).toBe('passed')
    expect(out.savedFixes).toEqual([keyOf(SEARCH, SEARCH_FILE)])
    expect(out.savedCleanupRepairs).toEqual([])
  })

  it('doesn\'t count as saved when its check confirms but the write isn\'t confirmed, shows the run step\'s outcome, and is put back', async () => {
    hoisted.runMcpHealer.mockImplementationOnce(async () => ({ attempts: [claimedFix(ADD)] }))
    playwrightStreams([result(ADD, 'passed', CLEANED)])
    const { ctx, checkpoint } = buildCtx([result(ADD, 'passed', NOT_FOUND)], false)

    const out = await runHealLoop(ctx)

    expect(checkpoint).toHaveBeenCalledTimes(1)
    expect(out.savedCleanupRepairs).toEqual([])
    expect(onDisk()).toBe(SAVED)
    // The saved script is the run step's, so its row shows the run step's outcome.
    expect(rowOf(ctx, ADD).cleanup?.outcome).toBe('not-confirmed')
    // Another attempt can't fix a write, so none is made.
    expect(hoisted.runMcpHealer).toHaveBeenCalledTimes(1)
  })

  it('is put back when its claimed fix left no code to judge', async () => {
    hoisted.runMcpHealer.mockImplementationOnce(async () => ({ attempts: [{ ...claimedFix(ADD), postHealCode: null }] })).mockResolvedValue({ attempts: [] })
    playwrightStreams([result(ADD, 'passed', CLEANED)])
    const { ctx } = buildCtx([result(ADD, 'passed', NOT_FOUND)])

    await runHealLoop(ctx)

    expect(onDisk()).toBe(SAVED)
  })

  it('is put back when its check throws', async () => {
    hoisted.runMcpHealer.mockImplementationOnce(async () => ({ attempts: [claimedFix(ADD)] }))
    hoisted.runPlaywright.mockRejectedValueOnce(new Error('the check stopped'))
    const { ctx } = buildCtx([result(ADD, 'passed', NOT_FOUND)])

    await expect(runHealLoop(ctx)).rejects.toThrow('the check stopped')

    expect(onDisk()).toBe(SAVED)
  })

  it('isn\'t sent when its file name can\'t be named alone on a check, and says so', async () => {
    const odd = path.join('tests', 'add an employee.spec.ts')
    const { ctx, logged } = buildCtx([result(ADD, 'passed', NOT_FOUND, odd)])

    await runHealLoop(ctx)

    expect(hoisted.runMcpHealer).not.toHaveBeenCalled()
    expect(hoisted.runPlaywright).not.toHaveBeenCalled()
    expect(logged).toContainEqual("repair · not-repaired · test: Add a new employee · its script's file name can't be run on its own, so its cleanup isn't repaired · it keeps its cleanup warning")
  })
})

describe('two tests that share a title', () => {
  const A = path.join('tests', 'a.spec.ts')
  const B = path.join('tests', 'b.spec.ts')

  it('are two repairs, each sent with the spec file its own result named, never merged into one', async () => {
    hoisted.runMcpHealer.mockResolvedValueOnce({ attempts: [] })
    const { ctx } = buildCtx([result(ADD, 'passed', NOT_FOUND, A), result(ADD, 'passed', NOT_FOUND, B)])

    await runHealLoop(ctx)

    const sent = (hoisted.runMcpHealer.mock.calls[0]![1] as Array<Record<string, unknown>>).filter(f => f.testName === ADD)
    expect(sent.map(f => f.file).sort()).toEqual([A, B])
    expect(sent.every(f => f.kind === 'cleanup')).toBe(true)
  })

  it('are judged and saved apart, by each one\'s own check outcome', async () => {
    hoisted.runMcpHealer.mockImplementationOnce(async () => ({ attempts: [claimedFix(ADD, A), claimedFix(ADD, B)] })).mockResolvedValue({ attempts: [] })
    playwrightStreams([result(ADD, 'passed', CLEANED, A), result(ADD, 'passed', STILL_NOT, B)])
    const { ctx } = buildCtx([result(ADD, 'passed', NOT_FOUND, A), result(ADD, 'passed', NOT_FOUND, B)])

    const out = await runHealLoop(ctx)

    expect(narrowedTo()[0]).toEqual(repairCheck(1, A, B))
    expect(out.savedCleanupRepairs).toEqual([keyOf(ADD, A)])
    expect([onDisk(A), onDisk(B)]).toEqual([EDITED, SAVED])
  })

  it('save each repair to its own script, found by the test id in its spec\'s header, not by title', async () => {
    // The real resolver, reading real headers: the two specs name two tests.
    const actual = await vi.importActual<typeof import('../resultParser.js')>('../resultParser.js')
    hoisted.resolveTestCaseId.mockImplementation(actual.resolveTestCaseId)
    hoisted.runMcpHealer.mockImplementationOnce(async () => {
      const a = { ...claimedFix(ADD, A), postHealCode: 'after a' }
      const b = { ...claimedFix(ADD, B), postHealCode: 'after b' }
      fs.writeFileSync(path.join(runDir, A), '// testCaseId=tc-a\n// DO NOT EDIT ABOVE THIS LINE\n')
      fs.writeFileSync(path.join(runDir, B), '// testCaseId=tc-b\n// DO NOT EDIT ABOVE THIS LINE\n')
      return { attempts: [a, b] }
    })
    playwrightStreams([result(ADD, 'passed', CLEANED, A), result(ADD, 'passed', { record: 'Casey-3', outcome: 'cleaned-up' }, B)])
    const { ctx, checkpoint } = buildCtx([result(ADD, 'passed', NOT_FOUND, A), result(ADD, 'passed', NOT_FOUND, B)])
    // The name map holds one id for the shared title, which must not be used.
    ctx.testNameToId = new Map([[ADD, 'tc-wrong']])

    const out = await runHealLoop(ctx)

    const saves = checkpoint.mock.calls.map(c => c[0] as { testCaseId: string; data: { healedCode: string } })
    expect(saves.map(s => [s.testCaseId, s.data.healedCode])).toEqual([['tc-a', 'after a'], ['tc-b', 'after b']])
    expect(out.savedCleanupRepairs).toEqual([keyOf(ADD, A), keyOf(ADD, B)])
  })
})

// A workflow bundle holds several tests in one spec file. A heal is saved
// as its whole file, so a file gets one edit per attempt.
describe('two tests in one bundle', () => {
  const BUNDLE = path.join('tests', 'employee-workflow.spec.ts')

  it('heal an ordinary failure first, and repair the other test\'s cleanup only once its file is free', async () => {
    hoisted.parseFailuresFromResultsJson.mockImplementation((_dir: string, file?: string) =>
      (file === undefined && hoisted.runMcpHealer.mock.calls.length === 0 ? [{ testName: SEARCH, file: BUNDLE, error: 'boom' }] : []))
    hoisted.runMcpHealer
      .mockImplementationOnce(async () => ({ attempts: [{ ...claimedFix(SEARCH, BUNDLE), originalError: 'boom' }] }))
      .mockImplementationOnce(async () => ({ attempts: [claimedFix(ADD, BUNDLE)] }))
    playwrightStreams(
      [result(ADD, 'passed', STILL_NOT, BUNDLE), result(SEARCH, 'passed', undefined, BUNDLE)],
      [result(ADD, 'passed', CLEANED, BUNDLE), result(SEARCH, 'passed', undefined, BUNDLE)],
    )
    const { ctx } = buildCtx([result(ADD, 'passed', NOT_FOUND, BUNDLE), result(SEARCH, 'failed', undefined, BUNDLE)])

    const out = await runHealLoop(ctx)

    // The ordinary failure is healed, never dropped; the repair waits a turn.
    expect(sentEach()).toEqual([[`${BUNDLE} ${SEARCH}`], [`${BUNDLE} ${ADD}`]])
    expect(narrowedTo()).toEqual([undefined, repairCheck(2, BUNDLE)])
    expect(out.savedFixes).toEqual([keyOf(SEARCH, BUNDLE)])
    expect(out.savedCleanupRepairs).toEqual([keyOf(ADD, BUNDLE)])
    // Each row is its own test's.
    expect(rowOf(ctx, ADD, BUNDLE).status).toBe('passed')
    expect(rowOf(ctx, SEARCH, BUNDLE).status).toBe('passed')
  })

  it('repair two cleanups in turn, each judged by its own outcome and keeping its own row', async () => {
    hoisted.runMcpHealer
      .mockImplementationOnce(async () => ({ attempts: [claimedFix(ADD, BUNDLE)] }))
      .mockImplementationOnce(async () => ({ attempts: [claimedFix(SEARCH, BUNDLE)] }))
    playwrightStreams(
      // Check 1: the first repair confirms; the other test, run with it, still doesn't.
      [result(ADD, 'passed', CLEANED, BUNDLE), result(SEARCH, 'passed', STILL_NOT, BUNDLE)],
      [result(ADD, 'passed', CLEANED, BUNDLE), result(SEARCH, 'passed', { record: 'Casey-4', outcome: 'cleaned-up' }, BUNDLE)],
    )
    const { ctx } = buildCtx([result(ADD, 'passed', NOT_FOUND, BUNDLE), result(SEARCH, 'passed', NOT_FOUND, BUNDLE)])

    const out = await runHealLoop(ctx)

    expect(sentEach()).toEqual([[`${BUNDLE} ${ADD}`], [`${BUNDLE} ${SEARCH}`]])
    expect(out.savedCleanupRepairs).toEqual([keyOf(ADD, BUNDLE), keyOf(SEARCH, BUNDLE)])
    expect(ctx.progress.results).toHaveLength(2)
    expect(rowOf(ctx, ADD, BUNDLE).name).toBe(ADD)
    expect(rowOf(ctx, SEARCH, BUNDLE).name).toBe(SEARCH)
  })

  // They share one cleanup hook, which a repair may change, and the file is
  // saved whole, so a repair holds only if the file's other tests keep
  // what they had.
  it('don\'t save a second repair that breaks the first one\'s saved cleanup, and put it back', async () => {
    hoisted.runMcpHealer
      .mockImplementationOnce(async () => ({ attempts: [claimedFix(ADD, BUNDLE)] }))
      .mockImplementationOnce(async () => {
        fs.writeFileSync(path.join(runDir, BUNDLE), 'both repaired')
        return { attempts: [{ ...claimedFix(SEARCH, BUNDLE), preHealCode: EDITED, postHealCode: 'both repaired' }] }
      })
    fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
    playwrightStreams(
      [result(ADD, 'passed', CLEANED, BUNDLE), result(SEARCH, 'passed', STILL_NOT, BUNDLE)],
      // The second repair confirms its own test, but the first one's cleanup no longer does.
      [result(ADD, 'passed', STILL_NOT, BUNDLE), result(SEARCH, 'passed', { record: 'Casey-4', outcome: 'cleaned-up' }, BUNDLE)],
    )
    const { ctx, checkpoint } = buildCtx([result(ADD, 'passed', NOT_FOUND, BUNDLE), result(SEARCH, 'passed', NOT_FOUND, BUNDLE)])

    const out = await runHealLoop(ctx)

    expect(checkpoint).toHaveBeenCalledTimes(1)
    expect(out.savedCleanupRepairs).toEqual([keyOf(ADD, BUNDLE)])
    // Back to the first repair, which was saved.
    expect(onDisk(BUNDLE)).toBe(EDITED)
    expect(rowOf(ctx, ADD, BUNDLE).cleanup?.outcome).toBe('cleaned-up')
  })

  it('don\'t save a repair that breaks the cleanup of a test that confirmed in the run step', async () => {
    hoisted.runMcpHealer.mockImplementation(async () => ({ attempts: [claimedFix(ADD, BUNDLE)] }))
    playwrightStreams(
      [result(ADD, 'passed', CLEANED, BUNDLE), result(SEARCH, 'passed', STILL_NOT, BUNDLE)],
      [result(ADD, 'passed', CLEANED, BUNDLE), result(SEARCH, 'passed', STILL_NOT, BUNDLE)],
    )
    const { ctx, checkpoint } = buildCtx([result(ADD, 'passed', NOT_FOUND, BUNDLE), result(SEARCH, 'passed', { record: 'Casey-9', outcome: 'cleaned-up' }, BUNDLE)])

    const out = await runHealLoop(ctx)

    expect(checkpoint).not.toHaveBeenCalled()
    expect(out.savedCleanupRepairs).toEqual([])
    expect(onDisk(BUNDLE)).toBe(SAVED)
  })

  it('don\'t save a repair that makes another test in the file fail', async () => {
    hoisted.runMcpHealer.mockImplementation(async () => ({ attempts: [claimedFix(ADD, BUNDLE)] }))
    playwrightStreams(
      [result(ADD, 'passed', CLEANED, BUNDLE), result(SEARCH, 'failed', undefined, BUNDLE)],
      [result(ADD, 'passed', CLEANED, BUNDLE), result(SEARCH, 'failed', undefined, BUNDLE)],
    )
    const { ctx, checkpoint } = buildCtx([result(ADD, 'passed', NOT_FOUND, BUNDLE), result(SEARCH, 'passed', undefined, BUNDLE)])

    const out = await runHealLoop(ctx)

    expect(checkpoint).not.toHaveBeenCalled()
    expect(out.savedCleanupRepairs).toEqual([])
    expect(onDisk(BUNDLE)).toBe(SAVED)
    expect(rowOf(ctx, SEARCH, BUNDLE).status).toBe('passed')
  })
})

describe('what is not a cleanup repair', () => {
  it('a passed test whose cleanup confirmed starts no heal at all', async () => {
    const { ctx } = buildCtx([result(ADD, 'passed', CLEANED), result(SEARCH, 'passed')])

    const out = await runHealLoop(ctx)

    expect(hoisted.runMcpHealer).not.toHaveBeenCalled()
    expect(out.savedCleanupRepairs).toEqual([])
  })

  it('a failed test is healed as a failure, whatever its cleanup did', async () => {
    hoisted.parseFailuresFromResultsJson.mockReturnValue([{ testName: ADD, file: FILE, error: 'boom' }])
    hoisted.runMcpHealer.mockResolvedValue({ attempts: [] })
    const { ctx } = buildCtx([result(ADD, 'failed', NOT_FOUND)])

    await runHealLoop(ctx)

    expect(sentFor(ADD)[0]).toEqual({ testName: ADD, file: FILE, error: 'boom' })
  })

  it('a saved fix of a failed test is reported as one, by its test, and checks the whole run', async () => {
    hoisted.parseFailuresFromResultsJson.mockReturnValueOnce([{ testName: ADD, file: FILE, error: 'boom' }])
    hoisted.runMcpHealer.mockImplementationOnce(async () => ({ attempts: [{ ...claimedFix(ADD), originalError: 'boom' }] }))
    playwrightStreams([result(ADD, 'passed')])
    const { ctx } = buildCtx([result(ADD, 'failed', NOT_FOUND)])

    const out = await runHealLoop(ctx)

    expect(narrowedTo()).toEqual([undefined])
    expect(out.savedFixes).toEqual([keyOf(ADD)])
    expect(out.savedCleanupRepairs).toEqual([])
    expect(onDisk()).toBe(EDITED)
  })

  it('a passed test whose result names no file can\'t be repaired, and says so', async () => {
    const { ctx, logged } = buildCtx([{ ...result(ADD, 'passed', NOT_FOUND), file: undefined }])

    await runHealLoop(ctx)

    expect(hoisted.runMcpHealer).not.toHaveBeenCalled()
    expect(logged).toContainEqual("repair · not-repaired · test: Add a new employee · couldn't find its script to fix its cleanup · it keeps its cleanup warning")
  })
})
