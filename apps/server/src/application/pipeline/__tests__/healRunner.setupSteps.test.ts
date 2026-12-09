/**
 * The heal loop tells sign-in steps from data setup steps, and keeps a
 * prerequisite test's missing value out of the hint queue (ADR 0041).
 *
 * Only a sign-in step (`isSignInStep`: a fixture with a role and no
 * `stateId`) gets the one-attempt cap and the lockout skip. A data setup
 * step runs after sign-in, so it gets the run's normal attempts. The
 * after-round marking reuses the rows the main lookup resolved, which on a
 * generation run come from the spec, not from the name.
 *
 * A failure that is a prerequisite test not handing on a value is neither a
 * script pattern nor an app pattern, so neither the healer's decline nor
 * the error seen while checking a claimed fix reaches hint extraction. The
 * third route, execution failures in the orchestrator, goes through
 * `executionFailuresForHints`, tested in prerequisiteValueMissing.test.ts.
 * Only its call is checked by source below, as `loginRefusedStopsRun.test.ts`
 * does: driving the whole run needs a browser and an app.
 *
 * The harness is the one `healRunner.standIn.test.ts` uses, with the
 * heal-loop row lookup and the chain loader stubbed.
 */
import { noRunUser } from '../../../infrastructure/playwright/__tests__/_runUser.js'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { fileURLToPath } from 'url'
import type { TestResult } from '@server/types/index.js'

let runDir = ''

const hoisted = vi.hoisted(() => {
  // The attempt cap is read once, when the heal loop loads.
  process.env.MAX_HEAL_ATTEMPTS = '2'
  return {
    runMcpHealer: vi.fn(),
    parseFailuresFromResultsJson: vi.fn(),
    resolveTestCaseId: vi.fn(),
    runPlaywright: vi.fn(),
    loadChainRows: vi.fn(),
    recordFailedHealAttempt: vi.fn(),
  }
})

vi.mock('@server/application/agents/healer.js', () => ({
  runMcpHealer: hoisted.runMcpHealer,
}))
vi.mock('../resultParser.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../resultParser.js')>()),
  parseFailuresFromResultsJson: hoisted.parseFailuresFromResultsJson,
  resolveTestCaseId: hoisted.resolveTestCaseId,
}))
vi.mock('@server/infrastructure/playwright/index.js', () => ({
  runPlaywright: hoisted.runPlaywright,
  loadFailureGrounding: vi.fn(() => ({})),
}))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  recordFailedHealAttempt: hoisted.recordFailedHealAttempt,
}))
vi.mock('../runArtifacts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runArtifacts.js')>()),
  loadChainRows: hoisted.loadChainRows,
}))

const { runHealLoop } = await import('../healRunner.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')
const { TestCase } = await import('@server/db/models/index.js')
const { handedOnValueMissingMessage } = await import('@server/application/runs/runtimeDataResolver.js')

type Status = 'passed' | 'failed'
type Row = {
  _id: string; name: string; type?: string; role?: string; stateId?: string; sourceLibraryId?: string; dependencies?: string[]
  /** Its spec, when not the one named after it. */
  file?: string
}

const result = (name: string, status: Status, error?: string, file?: string) =>
  ({ name, status, duration: 1, steps: [], ...(error ? { error } : {}), ...(file ? { file } : {}) }) as unknown as TestResult

/** The rows the heal loop and the chain check can find, by id. */
let rows: Record<string, Row> = {}

/** `row` with only the space-separated `fields`, as a Mongo projection. */
function selectFields(row: Row | undefined, fields: string): Partial<Row> | null {
  if (!row) return null
  return Object.fromEntries(fields.split(/\s+/).filter(f => f in row).map(f => [f, row[f as keyof Row]]))
}

const SIGN_IN: Row = { _id: 'tc-sign-in', name: 'Sign in as admin', type: 'fixture', role: 'admin' }
const SETUP: Row = { _id: 'tc-setup', name: 'Ensure leave type', type: 'fixture', role: 'admin', stateId: 'leave-type:exists' }
const CREATE: Row = { _id: 'tc-create', name: 'Create an employee', stateId: 'employee:exists', dependencies: [] }
const ACTIVE: Row = { _id: 'tc-active', name: 'Make the employee active', stateId: 'employee:active', dependencies: ['tc-create'] }
const TERMINATE: Row = { _id: 'tc-terminate', name: 'Terminate an employee', dependencies: ['tc-active'] }
const OTHER: Row = { _id: 'tc-other', name: 'Search employees', dependencies: [] }

const MISSING = `Error: ${handedOnValueMissingMessage('Create an employee', 'employeeId')}`

const fileOf = (name: string) => `tests/${name}.spec.ts`
const specOf = (row: Row) => row.file ?? fileOf(row.name)
const failureOf = (row: Row, error = 'boom') => ({ testName: row.name, file: specOf(row), error })

/** A heal the healer claims to have made for one test. */
function claimedFix(row: Row) {
  return {
    testName: row.name,
    file: specOf(row),
    healerClaimedFix: true,
    preHealCode: 'before',
    postHealCode: 'after',
    originalError: 'boom',
    changesDescription: 'fixed the locator',
  }
}

/** Each Playwright call streams the given results, in order. */
function playwrightStreams(...passes: TestResult[][]) {
  for (const pass of passes) {
    hoisted.runPlaywright.mockImplementationOnce(async (opts: { onTestComplete: (r: TestResult) => void }) => {
      for (const r of pass) opts.onTestComplete(r)
      return { exitCode: 0, signal: null, stderrTail: '' }
    })
  }
}

function buildCtx(failing: Row[], logs: string[]) {
  const recordFailure = vi.fn()
  const ctx: Parameters<typeof runHealLoop>[0] = {
    runId: 'run-1',
    runDir,
    runUser: noRunUser, request: {} as never,
    browserConfig: {} as never,
    progress: { results: failing.map(r => result(r.name, 'failed')) } as never,
    scriptCount: failing.length,
    configFile: 'playwright.config.ts',
    workspaceId: 'ws-1',
    orgId: 'org-1',
    variantId: 'var-1',
    tokenTracker: new TokenTracker(),
    checkpoint: { checkpoint: vi.fn(async () => {}) } as never,
    replayScriptIdByName: new Map(),
    testNameToId: new Map(),
    isCancelled: () => false,
    onProgress: () => {},
    log: (level, message) => { logs.push(level === 'debug' ? `debug: ${message}` : message) },
    hintTracker: { recordFailure } as never,
  }
  return { ctx, recordFailure }
}

/** The names of the failures each healer call was given. */
const healedNames = () =>
  hoisted.runMcpHealer.mock.calls.map(c => (c[1] as Array<{ testName: string }>).map(f => f.testName))

beforeEach(() => {
  Object.values(hoisted).forEach((m) => m.mockReset())
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heal-setup-steps-'))
  rows = Object.fromEntries([SIGN_IN, SETUP, CREATE, ACTIVE, TERMINATE, OTHER].map(r => [r._id, r]))
  // Identity comes from the spec, as on a generation run: a lookup by name
  // alone, with no spec, finds nothing.
  hoisted.resolveTestCaseId.mockImplementation(async (_name: string, _a: unknown, _b: unknown, fromSpec?: { file: string }) =>
    fromSpec ? Object.values(rows).find(r => specOf(r) === fromSpec.file)?._id : undefined)
  // The lookup returns only the fields it selects, as Mongo does, so a
  // field the heal loop forgets to select is missing here too: without
  // `stateId`, every data setup step would read as a sign-in step.
  vi.spyOn(TestCase, 'findById').mockImplementation(((id: string) => ({
    select: (fields: string) => ({ lean: async () => selectFields(rows[id], fields) }),
  })) as never)
  hoisted.loadChainRows.mockImplementation(async () => new Map(Object.entries(rows)))
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(runDir, { recursive: true, force: true })
})

describe('the heal loop and setup steps', () => {
  it('gives a data setup step a second attempt when its first claimed fix fails the check', async () => {
    hoisted.parseFailuresFromResultsJson.mockReturnValue([failureOf(SETUP)])
    hoisted.runMcpHealer.mockResolvedValue({ attempts: [claimedFix(SETUP)] })
    playwrightStreams([result(SETUP.name, 'failed')], [result(SETUP.name, 'failed')])
    const { ctx } = buildCtx([SETUP], [])

    await runHealLoop(ctx)

    expect(healedNames()).toEqual([[SETUP.name], [SETUP.name]])
  })

  it('gives a sign-in step no second attempt, found from its spec on a generation run', async () => {
    hoisted.parseFailuresFromResultsJson.mockReturnValue([failureOf(SIGN_IN)])
    hoisted.runMcpHealer.mockResolvedValue({ attempts: [claimedFix(SIGN_IN)] })
    playwrightStreams([result(SIGN_IN.name, 'failed')])
    const logs: string[] = []
    const { ctx } = buildCtx([SIGN_IN], logs)

    await runHealLoop(ctx)

    // The marking reused the row the main lookup resolved from the spec. A
    // second lookup by name alone finds nothing here, so without the reuse
    // the step would get a second attempt.
    expect(healedNames()).toEqual([[SIGN_IN.name]])
    expect(logs.join('\n')).toContain('repair · skipped · test: Sign in as admin · a sign-in step gets one repair a run, so the sign-in service never locks the account')
  })

  it('caps each of two sign-in steps that share a title, told apart by their specs', async () => {
    const admin: Row = { _id: 'tc-sign-in-admin', name: 'Sign in', type: 'fixture', role: 'admin', file: 'tests/_fixtures/sign-in-admin.spec.ts' }
    const viewer: Row = { _id: 'tc-sign-in-viewer', name: 'Sign in', type: 'fixture', role: 'viewer', file: 'tests/_fixtures/sign-in-viewer.spec.ts' }
    rows[admin._id] = admin
    rows[viewer._id] = viewer
    hoisted.parseFailuresFromResultsJson.mockReturnValue([failureOf(admin), failureOf(viewer)])
    hoisted.runMcpHealer.mockResolvedValue({ attempts: [claimedFix(admin), claimedFix(viewer)] })
    playwrightStreams([result('Sign in', 'failed'), result('Sign in', 'failed')])
    const { ctx } = buildCtx([admin, viewer], [])

    await runHealLoop(ctx)

    // Rows kept by title would give the second row for both, so the first
    // would get a second attempt.
    expect(healedNames()).toEqual([['Sign in', 'Sign in']])
  })

  it("does not skip a data setup step because its role's sign-in hit a lockout", async () => {
    const lockout = 'Error: Too many failed attempts. Try again later.'
    hoisted.parseFailuresFromResultsJson
      .mockReturnValueOnce([failureOf(SIGN_IN), failureOf(SETUP)])
      .mockReturnValueOnce([failureOf(SIGN_IN, lockout), failureOf(SETUP)])
      .mockReturnValue([failureOf(SIGN_IN), failureOf(SETUP)])
    hoisted.runMcpHealer
      .mockResolvedValueOnce({ attempts: [claimedFix(SIGN_IN), claimedFix(SETUP)] })
      .mockResolvedValue({ attempts: [] })
    playwrightStreams([result(SIGN_IN.name, 'failed', lockout), result(SETUP.name, 'failed')])
    const logs: string[] = []
    const { ctx } = buildCtx([SIGN_IN, SETUP], logs)

    await runHealLoop(ctx)

    expect(logs.join('\n')).toContain('repair · stopped · test: Sign in as admin · the app showed a lockout on this sign-in step, so no more repairs use the admin sign-in this run')
    expect(healedNames()).toEqual([[SIGN_IN.name, SETUP.name], [SETUP.name]])
    expect(logs.join('\n')).not.toContain('test: Ensure leave type · the admin sign-in showed a lockout earlier this run')
  })
})

describe('the heal loop and copies of a built-in sign-in helper', () => {
  it('declines a sign-in step copied from a built-in helper, with no model call', async () => {
    const copy: Row = { ...SIGN_IN, sourceLibraryId: 'okta' }
    rows[copy._id] = copy
    hoisted.parseFailuresFromResultsJson.mockReturnValue([failureOf(copy)])
    const logs: string[] = []
    const { ctx } = buildCtx([copy], logs)

    await runHealLoop(ctx)

    expect(hoisted.runMcpHealer).not.toHaveBeenCalled()
    expect(logs.join('\n')).toContain('set up from a built-in sign-in helper')
  })

  it('heals a data setup step copied from a built-in helper like any other test', async () => {
    const copy: Row = { ...SETUP, sourceLibraryId: 'okta' }
    rows[copy._id] = copy
    hoisted.parseFailuresFromResultsJson.mockReturnValue([failureOf(copy)])
    hoisted.runMcpHealer.mockResolvedValue({ attempts: [claimedFix(copy)] })
    playwrightStreams([result(copy.name, 'failed')], [result(copy.name, 'failed')])
    const logs: string[] = []
    const { ctx } = buildCtx([copy], logs)

    await runHealLoop(ctx)

    expect(healedNames()).toEqual([[copy.name], [copy.name]])
    expect(logs.join('\n')).not.toContain('set up from a built-in sign-in helper')
  })
})

describe('the heal loop keeps a missing handed-on value out of the hints', () => {
  it('draws no hint from the decline of a missing-value failure', async () => {
    hoisted.parseFailuresFromResultsJson.mockReturnValue([failureOf(TERMINATE, MISSING)])
    hoisted.runMcpHealer.mockResolvedValue({
      attempts: [{
        testName: TERMINATE.name,
        file: fileOf(TERMINATE.name),
        healerClaimedFix: false,
        preHealCode: 'before',
        postHealCode: null,
        originalError: MISSING,
        declineReason: 'left as it is',
        prerequisiteValueMissing: { providerName: CREATE.name, key: 'employeeId' },
      }],
    })
    const logs: string[] = []
    const { ctx, recordFailure } = buildCtx([TERMINATE], logs)

    await runHealLoop(ctx)

    expect(recordFailure).not.toHaveBeenCalled()
    expect(logs.join('\n')).not.toContain('Healer declined')
  })

  it('draws no hint when the check of a claimed fix hits the missing value, on the last round too', async () => {
    hoisted.parseFailuresFromResultsJson.mockReturnValue([failureOf(TERMINATE), failureOf(OTHER)])
    hoisted.runMcpHealer.mockResolvedValue({ attempts: [claimedFix(TERMINATE), claimedFix(OTHER)] })
    // Both rounds' checks: Terminate now hits the missing value, while
    // Search fails for a reason of its own.
    playwrightStreams(
      [result(TERMINATE.name, 'failed', MISSING), result(OTHER.name, 'failed', 'still broken')],
      [result(TERMINATE.name, 'failed', MISSING), result(OTHER.name, 'failed', 'still broken')],
    )
    const { ctx, recordFailure } = buildCtx([TERMINATE, OTHER], [])

    await runHealLoop(ctx)

    expect(hoisted.runMcpHealer).toHaveBeenCalledTimes(2)
    const recorded = recordFailure.mock.calls.map(c => c[0] as { testName: string; error: string })
    expect(recorded.map(r => r.testName)).toEqual([OTHER.name, OTHER.name])
    expect(recorded.some(r => r.error.includes("didn't hand on"))).toBe(false)
  })

  it('still draws a hint when the missing value names a test outside the chain', async () => {
    rows[TERMINATE._id] = { ...TERMINATE, dependencies: [] }
    hoisted.parseFailuresFromResultsJson.mockReturnValue([failureOf(TERMINATE)])
    hoisted.runMcpHealer.mockResolvedValue({ attempts: [claimedFix(TERMINATE)] })
    playwrightStreams([result(TERMINATE.name, 'failed', MISSING)], [result(TERMINATE.name, 'failed', MISSING)])
    const { ctx, recordFailure } = buildCtx([TERMINATE], [])

    await runHealLoop(ctx)

    expect(recordFailure).toHaveBeenCalledTimes(2)
  })

  it('checks each of two tests that share a title against its own chain', async () => {
    // Same title, two specs: one is down the chain from "Create an
    // employee", the other has no link to it.
    const inChain: Row = { ...TERMINATE, _id: 'tc-terminate-a', file: 'tests/terminate-a.spec.ts' }
    const noChain: Row = { ...TERMINATE, _id: 'tc-terminate-b', dependencies: [], file: 'tests/terminate-b.spec.ts' }
    rows[inChain._id] = inChain
    rows[noChain._id] = noChain
    // The chained one last, so rows kept by title would give its chain to both.
    hoisted.parseFailuresFromResultsJson.mockReturnValue([failureOf(noChain), failureOf(inChain)])
    hoisted.runMcpHealer.mockResolvedValue({ attempts: [claimedFix(noChain), claimedFix(inChain)] })
    playwrightStreams(
      [result(TERMINATE.name, 'failed', MISSING), result(TERMINATE.name, 'failed', MISSING)],
      [result(TERMINATE.name, 'failed', MISSING), result(TERMINATE.name, 'failed', MISSING)],
    )
    const { ctx, recordFailure } = buildCtx([noChain, inChain], [])

    await runHealLoop(ctx)

    const recordedFiles = recordFailure.mock.calls.map(c => (c[0] as { file: string }).file)
    expect(recordedFiles).toEqual([noChain.file, noChain.file])
  })

  it('checks each of two tests that share a title against its own check result', async () => {
    // Both are down the chain from "Create an employee". In the check, A
    // hits the missing value and B a broken locator, and B's result comes
    // first, so a match by title would give B's error to both.
    const a: Row = { ...TERMINATE, _id: 'tc-terminate-a', file: 'tests/terminate-a.spec.ts' }
    const b: Row = { ...TERMINATE, _id: 'tc-terminate-b', file: 'tests/terminate-b.spec.ts' }
    rows[a._id] = a
    rows[b._id] = b
    hoisted.parseFailuresFromResultsJson.mockReturnValue([failureOf(a), failureOf(b)])
    hoisted.runMcpHealer.mockResolvedValue({ attempts: [claimedFix(a), claimedFix(b)] })
    // As the streaming reporter gives it: the spec's full path.
    const checkResults = () => [
      result(TERMINATE.name, 'failed', 'Error: locator not found', path.join(runDir, specOf(b))),
      result(TERMINATE.name, 'failed', MISSING, path.join(runDir, specOf(a))),
    ]
    playwrightStreams(checkResults(), checkResults())
    const { ctx, recordFailure } = buildCtx([a, b], [])

    await runHealLoop(ctx)

    const recorded = recordFailure.mock.calls.map(c => c[0] as { file: string; error: string })
    expect(recorded).toEqual([
      expect.objectContaining({ file: b.file, error: 'Error: locator not found' }),
      expect.objectContaining({ file: b.file, error: 'Error: locator not found' }),
    ])
  })

  it('skips the failure in the execution-failure hints too, before recording it', () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const orchestrator = fs.readFileSync(path.resolve(here, '../orchestrator.ts'), 'utf-8')
    const record = orchestrator.indexOf("phase: 'execution',")
    expect(record).toBeGreaterThan(-1)
    const call = orchestrator.lastIndexOf('= await executionFailuresForHints(', record)
    expect(call).toBeGreaterThan(-1)
    const body = orchestrator.slice(orchestrator.lastIndexOf('const ', call), record)
    // Only where it is called: the run's results and folder go in, and the
    // hints are drawn from what comes out. What it keeps is tested in
    // prerequisiteValueMissing.test.ts.
    expect(body).toMatch(
      /^const (\w+) = await executionFailuresForHints\(\s*processed!\.results, runDir,[^\n]*\n\s*for \(const r of \1\) \{\s*hintTracker\.recordFailure\(\{\s*$/,
    )
  })
})

describe('the heal loop and a test that used up its setup', () => {
  const usedUpAttempt = (row: Row) => ({
    testName: row.name,
    file: specOf(row),
    healerClaimedFix: false,
    preHealCode: 'before',
    postHealCode: null,
    originalError: 'No Records Found timed out',
    declineReason: 'precondition-consumed',
  })

  it("says plainly that its setup can't run again, draws no hint, and doesn't count it as unfixed", async () => {
    hoisted.parseFailuresFromResultsJson.mockReturnValue([failureOf(CREATE)])
    hoisted.runMcpHealer.mockResolvedValue({ attempts: [usedUpAttempt(CREATE)] })
    const logs: string[] = []
    const { ctx, recordFailure } = buildCtx([CREATE], logs)

    await runHealLoop(ctx)

    const said = logs.join('\n')
    expect(said).toContain("repair · skipped · test: Create an employee · what it creates still exists from an earlier run, so it can't run again as written")
    expect(said).toContain('repair · skipped · the one failing test used up its setup, so no script needs a fix')
    expect(said).not.toContain('Healer declined')
    expect(said).not.toContain('could not fix any')
    expect(recordFailure).not.toHaveBeenCalled()
  })

  it('counts it apart when other tests could not be fixed', async () => {
    hoisted.parseFailuresFromResultsJson.mockReturnValue([failureOf(CREATE), failureOf(OTHER)])
    hoisted.runMcpHealer.mockResolvedValue({
      attempts: [usedUpAttempt(CREATE), { ...usedUpAttempt(OTHER), declineReason: 'locator not on the page' }],
    })
    const logs: string[] = []
    const { ctx } = buildCtx([CREATE, OTHER], logs)

    await runHealLoop(ctx)

    expect(logs.join('\n')).toContain('could not fix any of the 1 failing tests, and 1 more used up its setup')
  })

  it("logs a declined repair with a fixed reason, and the AI's own reason at no level", async () => {
    hoisted.parseFailuresFromResultsJson.mockReturnValue([failureOf(OTHER)])
    hoisted.runMcpHealer.mockResolvedValue({
      attempts: [{ ...usedUpAttempt(OTHER), declineReason: 'The row for librarian@example.test is gone from /loans' }],
    })
    const logs: string[] = []
    const { ctx } = buildCtx([OTHER], logs)

    await runHealLoop(ctx)

    expect(logs).toContain(`repair · not-repaired · test: ${OTHER.name} · the repair left the test as it was · look at the failure in the app, then edit the test or its plan`)
    // Not at debug either: the log routes return debug lines. The healer
    // keeps the reason in its server-only debug file.
    expect(logs.join('\n')).not.toContain('librarian@example.test')
  })
})
