/**
 * The heal check with own copies of a chain (ADR 0041): a heal is verified
 * only when every copy of the healed test passed the check. A copy whose
 * prerequisite failed never starts, so no reporter hears of it, and the
 * check's live results would read the test as passed from the copy that
 * ran. The check finishes its results from results.json first.
 *
 * Drives the REAL `runHealLoop`, with the healer, the failure parser and
 * Playwright mocked, as `healRunner.checkPass.test.ts` does; results.json
 * is real, in a temp run folder.
 */
import { noRunUser } from '../../../infrastructure/playwright/__tests__/_runUser.js'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { TestResult } from '@server/types/index.js'

const hoisted = vi.hoisted(() => ({
  runMcpHealer: vi.fn(),
  parseFailuresFromResultsJson: vi.fn(),
  resolveTestCaseId: vi.fn(),
  runPlaywright: vi.fn(),
}))

vi.mock('@server/application/agents/healer.js', () => ({ runMcpHealer: hoisted.runMcpHealer }))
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
const { runOutputDir } = await import('@server/infrastructure/playwright/runFolderNames.js')

const CREATE = 'Create an employee'
const SHARED = 'Provides employee:exists'
const COPY = 'Provides employee:exists (copy for Terminate an employee)'

let runDir = ''
/** The test's spec file, absolute, as every streamed result carries it. */
const createFile = () => path.join(runDir, 'tests', 'create.spec.ts')
beforeEach(() => {
  Object.values(hoisted).forEach(m => m.mockReset())
  hoisted.resolveTestCaseId.mockResolvedValue(null)
  hoisted.parseFailuresFromResultsJson.mockReturnValue([{ testName: CREATE, file: 'tests/create.spec.ts', error: 'boom' }])
  hoisted.runMcpHealer.mockResolvedValueOnce({
    attempts: [{ testName: CREATE, file: 'tests/create.spec.ts', healerClaimedFix: true, preHealCode: 'before', postHealCode: 'after', originalError: 'boom', changesDescription: 'fixed' }],
  }).mockResolvedValue({ attempts: [] })
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heal-copies-'))
})
afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }))

/** The check pass: the shared copy streams `passed`; the report lists the
 * copy for Terminate with `copyResults` (empty when it never started). */
function checkPass(copyResults: Array<{ status: string }>) {
  hoisted.runPlaywright.mockImplementationOnce(async (opts: { onTestComplete: (r: TestResult) => void }) => {
    opts.onTestComplete({ id: 'x', runId: 'run-1', category: 'crud', name: CREATE, file: createFile(), status: 'passed', steps: [], duration: 1 })
    if (copyResults.length > 0) {
      opts.onTestComplete({
        id: 'y', runId: 'run-1', category: 'crud', name: CREATE, file: createFile(), status: 'passed', steps: [], duration: 1,
        copy: 'tc-terminate', copyFor: 'Terminate an employee', order: 1,
      })
    }
    fs.mkdirSync(runOutputDir(runDir), { recursive: true })
    fs.writeFileSync(path.join(runOutputDir(runDir), 'results.json'), JSON.stringify({
      config: { projects: [{ name: SHARED, metadata: {} }, { name: COPY, metadata: { copy: 'tc-terminate', copyFor: 'Terminate an employee' } }] },
      // Each project's run of a test is its own entry, as Playwright writes it.
      suites: [{ title: 'create.spec.ts', file: 'create.spec.ts', specs: [
        { title: CREATE, file: 'create.spec.ts', tests: [{ projectName: SHARED, results: [{ status: 'passed' }] }] },
        { title: CREATE, file: 'create.spec.ts', tests: [{ projectName: COPY, results: copyResults }] },
      ] }],
    }))
    return { exitCode: 0, signal: null, stderrTail: '' }
  })
}

function buildCtx(logs: string[], progress: { results: TestResult[] }): Parameters<typeof runHealLoop>[0] {
  return {
    runId: 'run-1', runDir, runUser: noRunUser, request: {} as never, browserConfig: {} as never,
    progress: progress as never,
    scriptCount: 2, configFile: 'playwright.config.ts', workspaceId: 'ws-1', orgId: 'org-1', variantId: 'var-1',
    tokenTracker: new TokenTracker(),
    checkpoint: { checkpoint: vi.fn(async () => {}) } as never,
    replayScriptIdByName: new Map(), testNameToId: new Map(),
    isCancelled: () => false, onProgress: () => {},
    log: (_level, message) => { logs.push(message) },
    hintTracker: { recordFailure: vi.fn() } as never,
  }
}

describe('the heal check with own copies', () => {
  it('doesn\'t verify a heal when one copy passed and another never started', async () => {
    checkPass([])
    const logs: string[] = []
    const progress = { results: [{ id: 'f', runId: 'run-1', category: 'crud', name: CREATE, file: createFile(), status: 'failed', steps: [], duration: 1 } as TestResult] }

    const { verifiedHeals } = await runHealLoop(buildCtx(logs, progress))

    expect(verifiedHeals).toEqual([])
    expect(logs).toContain('repair · done · the re-run passed for 0 of 1 changed test')
    expect(progress.results.find(r => r.name === CREATE)).toMatchObject({
      status: 'skipped', error: 'Didn\'t run in the copy for "Terminate an employee".',
    })
  })

  it('verifies the heal when every copy passed the check', async () => {
    checkPass([{ status: 'passed' }])
    const logs: string[] = []
    const progress = { results: [{ id: 'f', runId: 'run-1', category: 'crud', name: CREATE, file: createFile(), status: 'failed', steps: [], duration: 1 } as TestResult] }

    const { verifiedHeals } = await runHealLoop(buildCtx(logs, progress))

    expect(verifiedHeals.map(h => h.testName)).toEqual([CREATE])
    expect(logs).toContain('repair · done · the re-run passed for 1 of 1 changed test')
  })
})
