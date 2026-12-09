/**
 * The heal loop's check pass: it names itself to the Playwright run, so
 * the tests it re-runs get their own "new value each run" values, and its
 * "the re-run passed for X of Y changed tests" line counts the healed tests by their own
 * check result.
 *
 * Drives the REAL `runHealLoop`, with the healer, the result parser and
 * Playwright mocked, on the shape of the run that found the bug: test A
 * passed, B and D failed and were healed, and the check then failed A
 * (its first pass's team already existed) while B and D passed. Before the
 * fix, the check reused A's first-pass value and the log said "1/2".
 */
import { noRunUser } from '../../../infrastructure/playwright/__tests__/_runUser.js'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { TestResult } from '@server/types/index.js'

const hoisted = vi.hoisted(() => ({
  runMcpHealer: vi.fn(),
  parseFailuresFromResultsJson: vi.fn(),
  resolveTestCaseId: vi.fn(),
  runPlaywright: vi.fn(),
}))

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
// A heal whose check fails is recorded as tried; no database here.
vi.mock('@server/domain/testScripts/scriptRepository.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/domain/testScripts/scriptRepository.js')>()),
  recordFailedHealAttempt: vi.fn(async () => {}),
}))

const { runHealLoop } = await import('../healRunner.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')
const { RUN_PASS_ENV } = await import('@server/application/fixtures/runtime.js')

type Status = 'passed' | 'failed'
const result = (name: string, status: Status) => ({ name, status, duration: 1, steps: [] }) as unknown as TestResult

/** A heal the healer claims to have made for one test. */
function claimedFix(testName: string) {
  return {
    testName,
    file: `tests/${testName}.spec.ts`,
    healerClaimedFix: true,
    preHealCode: 'before',
    postHealCode: 'after',
    originalError: 'boom',
    changesDescription: 'fixed the locator',
  }
}

/** Each Playwright call streams the given results, in order. */
function playwrightStreams(...passes: Array<Array<[string, Status]>>) {
  for (const pass of passes) {
    hoisted.runPlaywright.mockImplementationOnce(async (opts: { onTestComplete: (r: TestResult) => void }) => {
      for (const [name, status] of pass) opts.onTestComplete(result(name, status))
      return { exitCode: 0, signal: null, stderrTail: '' }
    })
  }
}

function buildCtx(logs: string[]): Parameters<typeof runHealLoop>[0] {
  return {
    runId: 'run-1',
    runDir: '/tmp/run-1',
    runUser: noRunUser, request: {} as never,
    browserConfig: {} as never,
    progress: {
      results: [result('A', 'passed'), result('B', 'failed'), result('D', 'failed')],
    } as never,
    scriptCount: 3,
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
    log: (_level, message) => { logs.push(message) },
    hintTracker: { recordFailure: vi.fn() } as never,
    extraEnv: { AUTH_ADMIN_USERNAME: 'admin' },
  }
}

beforeEach(() => {
  Object.values(hoisted).forEach((m) => m.mockReset())
  hoisted.resolveTestCaseId.mockResolvedValue(null)
  hoisted.parseFailuresFromResultsJson.mockReturnValue([
    { testName: 'B', file: 'tests/B.spec.ts', error: 'boom' },
    { testName: 'D', file: 'tests/D.spec.ts', error: 'boom' },
  ])
})

describe('the heal check pass', () => {
  it('names itself to Playwright, keeping the run environment, with its own name on each attempt', async () => {
    hoisted.runMcpHealer
      .mockResolvedValueOnce({ attempts: [claimedFix('B'), claimedFix('D')] })
      .mockResolvedValueOnce({ attempts: [claimedFix('A')] })
    // Attempt 1's check fails A; attempt 2 heals A and its check passes.
    playwrightStreams(
      [['A', 'failed'], ['B', 'passed'], ['D', 'passed']],
      [['A', 'passed'], ['B', 'passed'], ['D', 'passed']],
    )

    await runHealLoop(buildCtx([]))

    expect(hoisted.runPlaywright).toHaveBeenCalledTimes(2)
    const env = (call: number) => hoisted.runPlaywright.mock.calls[call]![0].extraEnv as Record<string, string>
    expect(env(0)).toEqual({ AUTH_ADMIN_USERNAME: 'admin', [RUN_PASS_ENV]: 'heal-1' })
    expect(env(1)).toEqual({ AUTH_ADMIN_USERNAME: 'admin', [RUN_PASS_ENV]: 'heal-2' })
  })

  it('lets the run write its config again before each check, after the heal\'s edit', async () => {
    const order: string[] = []
    hoisted.runMcpHealer
      .mockImplementationOnce(async () => { order.push('heal 1'); return { attempts: [claimedFix('B'), claimedFix('D')] } })
      .mockImplementationOnce(async () => { order.push('heal 2'); return { attempts: [claimedFix('A')] } })
    for (const n of [1, 2]) {
      hoisted.runPlaywright.mockImplementationOnce(async (opts: { onTestComplete: (r: TestResult) => void }) => {
        order.push(`check ${n}`)
        opts.onTestComplete(result('A', n === 1 ? 'failed' : 'passed'))
        return { exitCode: 0, signal: null, stderrTail: '' }
      })
    }
    await runHealLoop({ ...buildCtx([]), beforeCheck: async () => { order.push('config') } })
    expect(order).toEqual(['heal 1', 'config', 'check 1', 'heal 2', 'config', 'check 2'])
  })

  it('never checks a fix under a config that couldn\'t be written: nothing runs, nothing is saved, and the run keeps its results', async () => {
    hoisted.runMcpHealer.mockResolvedValue({ attempts: [claimedFix('B'), claimedFix('D')] })
    const logs: string[] = []
    const ctx = { ...buildCtx(logs), beforeCheck: async () => { throw new Error('database unreachable') } }
    const before = [...ctx.progress.results]

    const healed = await runHealLoop(ctx)

    expect(hoisted.runPlaywright).not.toHaveBeenCalled()
    // The next attempt would hit the same wall, so the model isn't asked again.
    expect(hoisted.runMcpHealer).toHaveBeenCalledTimes(1)
    expect(healed.verifiedHeals).toEqual([])
    expect(healed.savedFixes).toEqual([])
    expect(ctx.progress.results).toEqual(before)
    expect(logs).toContainEqual("repair · error · couldn't work out who the check signs in as, so the repairs weren't checked and none was saved")
  })

  it('says the re-run passed for 2 of 2 changed tests when both healed tests pass, though another test failed the check', async () => {
    hoisted.runMcpHealer
      .mockResolvedValueOnce({ attempts: [claimedFix('B'), claimedFix('D')] })
      .mockResolvedValueOnce({ attempts: [] })
    playwrightStreams([['A', 'failed'], ['B', 'passed'], ['D', 'passed']])
    const logs: string[] = []

    await runHealLoop(buildCtx(logs))

    expect(logs).toContain('repair · done · the re-run passed for 2 of 2 changed tests')
  })

  it('keeps the count of tests that were not written through the summary it rebuilds', async () => {
    hoisted.runMcpHealer
      .mockResolvedValueOnce({ attempts: [claimedFix('B'), claimedFix('D')] })
      .mockResolvedValueOnce({ attempts: [] })
    playwrightStreams([['A', 'passed'], ['B', 'passed'], ['D', 'passed']])
    const ctx = buildCtx([])
    // What the generator left: two tests it could not write, which never
    // ran, so the results alone can't count them again.
    ;(ctx.progress as { summary?: unknown }).summary = { total: 3, passed: 1, failed: 2, skipped: 0, generationFailed: 2 }
    const seen: Array<number | undefined> = []
    ctx.onProgress = (p) => { seen.push(p.summary?.generationFailed) }

    await runHealLoop(ctx)

    expect(ctx.progress.summary).toMatchObject({ total: 3, passed: 3, failed: 0, generationFailed: 2 })
    // Every summary saved while the check ran kept it, not only the last.
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every(n => n === 2)).toBe(true)
  })

  it('counts only the healed tests that passed the check', async () => {
    hoisted.runMcpHealer
      .mockResolvedValueOnce({ attempts: [claimedFix('B'), claimedFix('D')] })
      .mockResolvedValueOnce({ attempts: [] })
    playwrightStreams([['A', 'passed'], ['B', 'passed'], ['D', 'failed']])
    const logs: string[] = []

    await runHealLoop(buildCtx(logs))

    expect(logs).toContain('repair · done · the re-run passed for 1 of 2 changed tests')
  })

  // The orchestrator works the issue counts out again after each check,
  // for every result that check saved: the next check writes its traces
  // where this one's are.
  describe('the issue recount after each check', () => {
    function ctxWithRecount() {
      const onCheckFinished = vi.fn(async (_runPass: string) => {})
      return { ctx: { ...buildCtx([]), onCheckFinished }, onCheckFinished }
    }

    it("recounts after a check with the check's pass name", async () => {
      hoisted.runMcpHealer
        .mockResolvedValueOnce({ attempts: [claimedFix('B')] })
        .mockResolvedValueOnce({ attempts: [] })
      playwrightStreams([['A', 'passed'], ['B', 'passed'], ['D', 'failed']])
      const { ctx, onCheckFinished } = ctxWithRecount()

      await runHealLoop(ctx)

      expect(onCheckFinished.mock.calls).toEqual([['heal-1']])
    })

    // B saves in heal-1 and is counted while heal-1's trace is there. If its
    // heal-2 save then fails, heal-2's recount reads only heal-2's results,
    // so B keeps the heal-1 counts that match its saved result.
    it("recounts a check's results before the next check runs", async () => {
      hoisted.runMcpHealer
        .mockResolvedValueOnce({ attempts: [claimedFix('B'), claimedFix('D')] })
        .mockResolvedValueOnce({ attempts: [claimedFix('A')] })
      playwrightStreams([['A', 'failed'], ['B', 'passed'], ['D', 'passed']], [['A', 'passed'], ['B', 'passed']])
      const { ctx, onCheckFinished } = ctxWithRecount()

      await runHealLoop(ctx)

      expect(onCheckFinished.mock.calls).toEqual([['heal-1'], ['heal-2']])
      const [firstCheck, secondCheck] = hoisted.runPlaywright.mock.invocationCallOrder
      const [firstRecount, secondRecount] = onCheckFinished.mock.invocationCallOrder
      expect(firstCheck).toBeLessThan(firstRecount!)
      expect(firstRecount).toBeLessThan(secondCheck!)
      expect(secondCheck).toBeLessThan(secondRecount!)
    })

    it('recounts nothing when the healer fixed nothing, as no check ran', async () => {
      hoisted.runMcpHealer.mockResolvedValueOnce({ attempts: [] })
      const { ctx, onCheckFinished } = ctxWithRecount()

      await runHealLoop(ctx)

      expect(hoisted.runPlaywright).not.toHaveBeenCalled()
      expect(onCheckFinished).not.toHaveBeenCalled()
    })
  })

  // A heal that typed a value no field held made a field for it. The field
  // joins the test's plan with the saved fix, and only then.
  describe('fields a heal made', () => {
    afterEach(() => { vi.restoreAllMocks() })

    it('saves them on the plan when the fix is saved, and not when its check fails', async () => {
      const { testCaseRepo } = await import('@server/domain/testCases/index.js')
      const { TestCase } = await import('@server/db/models/index.js')
      const add = vi.spyOn(testCaseRepo, 'addPlannedDataFields').mockResolvedValue(['employeeName'])
      vi.spyOn(testCaseRepo, 'findPlanFieldsById').mockResolvedValue(null)
      vi.spyOn(TestCase, 'findById').mockReturnValue({ select: () => ({ lean: async () => null }) } as never)
      hoisted.resolveTestCaseId.mockImplementation(async (name: string) => `tc-${name}`)
      const field = { key: 'employeeName', value: 'Pat Kim', source: 'fill' }
      hoisted.runMcpHealer
        .mockResolvedValueOnce({ attempts: [{ ...claimedFix('B'), addedDataFields: [field] }, { ...claimedFix('D'), addedDataFields: [field] }] })
        .mockResolvedValueOnce({ attempts: [] })
      playwrightStreams([['A', 'passed'], ['B', 'passed'], ['D', 'failed']])
      const ctx = { ...buildCtx([]), checkpoint: { checkpoint: vi.fn(async () => true) } as never }

      await runHealLoop(ctx)

      expect(add.mock.calls).toEqual([['tc-B', [field]]])
    })
  })
})
