/**
 * The repair's lines in the run log: what each try changed, read from
 * the scripts and never from the AI's description; "repaired" only when the
 * re-run passed; and, once the tries are over, one line for a test still
 * failing naming its step, why, what each try changed, and what to do next.
 *
 * Drives the REAL `runHealLoop`, with the healer, the result parser and
 * Playwright mocked, as the check-pass test does.
 */
import { noRunUser } from '../../../infrastructure/playwright/__tests__/_runUser.js'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { TestResult } from '@server/types/index.js'
import { runLogWordsOfOldLine, type RunLogWords } from '@ottotester/shared-types'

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
const result = (name: string, status: Status) => ({
  name, status, duration: 1, steps: [],
  ...(status === 'failed' ? { failedStep: 'Click Search', failureKind: 'selector-not-found' } : {}),
}) as unknown as TestResult

const script = (address: string, check: string) => [
  "test('B', async ({ page }) => {",
  "  await test.step('Open the loans page', async () => {",
  `    await page.goto(appUrl('${address}'))`,
  '  })',
  "  await test.step('Click Search', async () => {",
  `    await expect(page.getByText('${check}')).toBeVisible()`,
  '  })',
  '})',
].join('\n')

/** A heal the healer claims to have made for one test, from one script to
 * another, described by the AI in words the run log must not show. */
function claimedFix(testName: string, before: string, after: string) {
  return {
    testName,
    file: `tests/${testName}.spec.ts`,
    healerClaimedFix: true,
    preHealCode: before,
    postHealCode: after,
    originalError: 'boom',
    changesDescription: 'AI-OWN-WORDS: repointed the route',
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

function buildCtx(logs: string[], withWords?: Array<{ message: string; words?: RunLogWords }>): Parameters<typeof runHealLoop>[0] {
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
    log: (_level, message, _details, _agent, _modelSpec, words) => { logs.push(message); withWords?.push({ message, words }) },
    hintTracker: { recordFailure: vi.fn() } as never,
    extraEnv: { AUTH_ADMIN_USERNAME: 'admin' },
  }
}

const { TestCase } = await import('@server/db/models/index.js')

/** Each test's plan: its steps are what the lines name. */
const planSteps = [{ perform: 'Open the loans page', expect: [] }, { perform: 'Click Search', expect: [] }]

beforeEach(() => {
  Object.values(hoisted).forEach((m) => m.mockReset())
  hoisted.resolveTestCaseId.mockImplementation(async (name: string) => `tc-${name}`)
  vi.spyOn(TestCase, 'findById').mockImplementation(((id: string) => ({
    select: () => ({ lean: async () => ({ _id: id, name: id.slice(3), mcpSteps: planSteps }) }),
  })) as never)
  hoisted.parseFailuresFromResultsJson.mockReturnValue([
    { testName: 'B', file: 'tests/B.spec.ts', error: 'boom' },
    { testName: 'D', file: 'tests/D.spec.ts', error: 'boom' },
  ])
})
afterEach(() => { vi.restoreAllMocks() })

describe('the repair lines in the run log', () => {
  it('names each try\'s change, says repaired only after a passing re-run, and ends with one line for the test still failing', async () => {
    hoisted.runMcpHealer
      .mockResolvedValueOnce({ attempts: [claimedFix('B', script('/loans', 'Grace'), script('/web/loans', 'Grace')), claimedFix('D', script('/a', 'x'), script('/b', 'x'))] })
      .mockResolvedValueOnce({ attempts: [claimedFix('B', script('/web/loans', 'Grace'), script('/web/loans', 'Grace H.'))] })
    // B fails both re-runs; D passes the first.
    playwrightStreams(
      [['A', 'passed'], ['B', 'failed'], ['D', 'passed']],
      [['A', 'passed'], ['B', 'failed'], ['D', 'passed']],
    )
    const logs: string[] = []

    await runHealLoop({ ...buildCtx(logs), checkpoint: { checkpoint: vi.fn(async () => true) } as never })

    expect(logs).toContain('repair · retried · test: B · changed the page address in step 1 · running it again to check')
    expect(logs).toContain('repair · retried · test: B · changed a check in step 2 · running it again to check')
    expect(logs).toContain('repair · repaired · test: D · the re-run passed, so the repaired script is saved')
    expect(logs).not.toContainEqual(expect.stringContaining('repair · repaired · test: B'))
    // The re-run's failed line, then the one line once the tries are over.
    expect(logs).toContain("repair · failed · test: B · step 2: Click Search · the step's element never appeared · look at step 2 in the app, then edit the step or the test")
    expect(logs.filter(l => l.startsWith('repair · not-repaired'))).toEqual([
      "repair · not-repaired · test: B · step 2: Click Search · the step's element never appeared · " +
      'tried 2 times: changed the page address in step 1, then changed a check in step 2 · look at step 2 in the app, then edit the step or the test',
    ])
    // The test still failing is the stage's last test line; the stage's own
    // end line follows, with its counts.
    expect(logs.at(-2)).toMatch(/^repair · not-repaired · test: B/)
    expect(logs.at(-1)).toMatch(/^repair · done · repaired \d+ tests? · \d+ tests? still failing$/)
    // The AI's own description of its change is never in the run log.
    expect(logs.join('\n')).not.toContain('AI-OWN-WORDS')
  })

  it('says nothing about a test as not repaired once a later try repairs it', async () => {
    hoisted.runMcpHealer
      .mockResolvedValueOnce({ attempts: [claimedFix('B', script('/loans', 'Grace'), script('/web/loans', 'Grace'))] })
      .mockResolvedValueOnce({ attempts: [claimedFix('B', script('/web/loans', 'Grace'), script('/web/loans', 'Grace H.'))] })
    hoisted.parseFailuresFromResultsJson.mockReturnValue([{ testName: 'B', file: 'tests/B.spec.ts', error: 'boom' }])
    playwrightStreams([['B', 'failed']], [['B', 'passed']])
    const logs: string[] = []

    await runHealLoop({ ...buildCtx(logs), checkpoint: { checkpoint: vi.fn(async () => true) } as never })

    expect(logs).toContain('repair · repaired · test: B · the re-run passed, so the repaired script is saved')
    expect(logs.filter(l => l.startsWith('repair · not-repaired'))).toEqual([])
  })

  it("still names a test it couldn't repair when saving the record of the try fails", async () => {
    const { recordFailedHealAttempt } = await import('@server/domain/testScripts/scriptRepository.js')
    vi.mocked(recordFailedHealAttempt).mockRejectedValueOnce(new Error('database unreachable'))
    hoisted.runMcpHealer
      .mockResolvedValueOnce({ attempts: [claimedFix('B', script('/loans', 'Grace'), script('/web/loans', 'Grace'))] })
      .mockResolvedValueOnce({ attempts: [] })
    hoisted.parseFailuresFromResultsJson.mockReturnValue([{ testName: 'B', file: 'tests/B.spec.ts', error: 'boom' }])
    playwrightStreams([['B', 'failed']])
    const logs: string[] = []

    await runHealLoop({ ...buildCtx(logs), checkpoint: { checkpoint: vi.fn(async () => true) } as never })

    expect(logs.filter(l => l.startsWith('repair · not-repaired'))).toEqual([
      "repair · not-repaired · test: B · step 2: Click Search · the step's element never appeared · " +
      'tried once: changed the page address in step 1 · look at step 2 in the app, then edit the step or the test',
    ])
  })

  it('ends with a line for a test the healer declined, with no try to name', async () => {
    hoisted.runMcpHealer.mockResolvedValue({ attempts: [] })
    hoisted.parseFailuresFromResultsJson.mockReturnValue([{ testName: 'B', file: 'tests/B.spec.ts', error: 'boom' }])
    const logs: string[] = []

    await runHealLoop({ ...buildCtx(logs), checkpoint: { checkpoint: vi.fn(async () => true) } as never })

    expect(hoisted.runPlaywright).not.toHaveBeenCalled()
    expect(logs.filter(l => l.startsWith('repair · not-repaired'))).toEqual([
      "repair · not-repaired · test: B · step 2: Click Search · the step's element never appeared · look at step 2 in the app, then edit the step or the test",
    ])
  })
})

describe("the repair lines' words", () => {
  it('reach the run log with every repair line, as data matching the line', async () => {
    hoisted.runMcpHealer
      .mockResolvedValueOnce({ attempts: [claimedFix('B', script('/loans', 'Grace'), script('/web/loans', 'Grace')), claimedFix('D', script('/a', 'x'), script('/b', 'x'))] })
      .mockResolvedValueOnce({ attempts: [claimedFix('B', script('/web/loans', 'Grace'), script('/web/loans', 'Grace H.'))] })
    playwrightStreams(
      [['A', 'passed'], ['B', 'failed'], ['D', 'passed']],
      [['A', 'passed'], ['B', 'failed'], ['D', 'passed']],
    )
    const logs: string[] = []
    const withWords: Array<{ message: string; words?: RunLogWords }> = []

    await runHealLoop({ ...buildCtx(logs, withWords), checkpoint: { checkpoint: vi.fn(async () => true) } as never })

    const lines = withWords.filter(l => l.message.startsWith('repair · '))
    expect(lines.map(l => l.words?.result)).toEqual(expect.arrayContaining(['retried', 'repaired', 'failed', 'not-repaired', 'done']))
    // The words match the text, plus the link to the test a line is about.
    for (const { words, message } of lines) {
      const { testRef, ...fromText } = words ?? ({} as RunLogWords)
      expect(fromText).toEqual(runLogWordsOfOldLine(message))
      // A check's pass line names the test with no link; every other line
      // about a test links to it.
      if (words?.test && words.result !== 'passed') expect(testRef).toEqual({ kind: 'test', id: `tc-${words.test}` })
      else expect(testRef).toBeUndefined()
    }
    expect(lines.find(l => l.words?.result === 'not-repaired')?.words).toEqual({ stage: 'repair', result: 'not-repaired', test: 'B', stepNumber: 2, stepWords: 'Click Search', testRef: { kind: 'test', id: 'tc-B' } })
  })

  it("pass on the healer's own line's words to the run log", async () => {
    const words: RunLogWords = { stage: 'repair', result: 'done' }
    hoisted.runMcpHealer.mockImplementation(async (ctx: { log: (...a: unknown[]) => void }) => {
      ctx.log('info', 'repair · done · changed 0 of 1 failing test, running them again to check', undefined, undefined, undefined, words)
      return { attempts: [] }
    })
    hoisted.parseFailuresFromResultsJson.mockReturnValue([{ testName: 'B', file: 'tests/B.spec.ts', error: 'boom' }])
    const logs: string[] = []
    const withWords: Array<{ message: string; words?: RunLogWords }> = []

    await runHealLoop({ ...buildCtx(logs, withWords), checkpoint: { checkpoint: vi.fn(async () => true) } as never })

    expect(withWords.find(l => l.message.startsWith('repair · done · changed 0'))?.words).toEqual(words)
  })
})
