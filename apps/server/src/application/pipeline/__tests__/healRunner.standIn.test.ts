/**
 * The heal step leaves a stand-in alone (ADR 0041). A needed prerequisite
 * test with no saved script gets a stand-in spec that fails on purpose; a
 * passing "fix" of it would be saved as that test's script without ever
 * being seen working, so it is never sent to the healer. The harness is
 * the one `healRunner.checkPass.test.ts` uses, with a real run folder.
 */
import { noRunUser } from '../../../infrastructure/playwright/__tests__/_runUser.js'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { TestResult } from '@server/types/index.js'

let runDir = ''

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
    runDir,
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

afterEach(() => {
  if (runDir) fs.rmSync(runDir, { recursive: true, force: true })
})

describe('the heal step and stand-ins', () => {
  it('sends a real failing test to the healer, and never a stand-in', async () => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heal-standin-'))
    const { writeMissingPrerequisiteStandIns } = await import('../runArtifacts.js')
    writeMissingPrerequisiteStandIns([{ name: 'B', file: 'tests/B.spec.ts' }], runDir)
    fs.writeFileSync(path.join(runDir, 'tests', 'D.spec.ts'), "test('D', () => {})")
    hoisted.runMcpHealer.mockResolvedValue({ attempts: [] })
    playwrightStreams([['A', 'passed'], ['B', 'failed'], ['D', 'failed']])
    const logs: string[] = []

    await runHealLoop(buildCtx(logs))

    expect(hoisted.runMcpHealer).toHaveBeenCalled()
    // The failures go to the healer after its context.
    const sent = JSON.stringify(hoisted.runMcpHealer.mock.calls.map(c => c.slice(1)))
    expect(sent).toContain('tests/D.spec.ts')
    expect(sent).not.toContain('tests/B.spec.ts')
  })
})
