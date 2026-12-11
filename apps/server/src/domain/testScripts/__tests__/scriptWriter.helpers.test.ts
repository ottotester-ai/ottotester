/**
 * writeScriptsToDisk — runtime helper companion files (replay-path fix).
 *
 * Regression for the silent "0 passed, 0 failed, 0 skipped" replay: the
 * replay/heal materialization path must write `tests/shared-set.ts` (and
 * `tests/fixture-output.ts`) to disk, because every data-driven spec
 * does `import { readData } from './shared-set'`.
 * Without the helper file the spec fails to LOAD and Playwright discovers
 * zero tests. The AI-mode scaffold wrote these; the replay path didn't —
 * this pins that they now land at the single materialization seam.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

vi.mock('@server/infrastructure/playwright/index.js', () => ({
  generatePlaywrightConfig: () => '// playwright.config',
  // scriptWriter resolves slow-motion through this
  // helper before the config write; stub mirrors the real precedence.
  resolveSlowMotionMs: (t: number | undefined, v: number | undefined, e: number | undefined) =>
    typeof t === 'number' && t > 0 ? t : (v ?? e),
  mapCaptureSettings: () => ({ trace: 'off', screenshot: 'off' }),
  STREAMING_REPORTER_CODE: '// streaming',
  resultsReporterSource: () => '// mongo',
  RESULTS_REPORTER_FILE: 'results-reporter.cjs',
  runPlaywright: vi.fn(),
}))
vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: {
    findByIds: vi.fn().mockResolvedValue([]),
    findProvidersForVariant: vi.fn().mockResolvedValue([]),
    findProvidersWithDependents: vi.fn().mockResolvedValue({ providers: [], dependents: [] }),
  },
}))
// scriptWriter imports this as `./scriptRepository.js`; mock the same
// resolved module so the spec-write path's header fix-up doesn't hit a
// real Mongoose query (which would hang the test with no DB).
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  setScriptCode: vi.fn().mockResolvedValue(undefined),
  findByIds: vi.fn().mockResolvedValue([]),
  findByTestCaseIds: vi.fn().mockResolvedValue([]),
}))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findById: vi.fn().mockResolvedValue(null),
}))
vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({
  findById: vi.fn().mockResolvedValue(null),
  findByIds: vi.fn().mockResolvedValue([]),
}))
vi.mock('@server/application/fixtures/service.js', () => ({
  getFixturePlans: vi.fn().mockResolvedValue([]),

  materializeFixtureSpecs: vi.fn().mockResolvedValue(0),
}))
// Sentinel helper sources so the assertion proves THESE constants are the
// content written, isolated from the real (large) helper bodies.
vi.mock('@server/application/fixtures/runtime.js', () => ({
  SHARED_SET_HELPER_SOURCE: '// SHARED_SET_SENTINEL readData',
  FIXTURE_OUTPUT_HELPER_SOURCE: '// FIXTURE_OUTPUT_SENTINEL writeFixtureOutput',
  NUMBER_HELPER_SOURCE: '// NUMBER_SENTINEL readNumber',
  SORT_HELPER_SOURCE: '// SORT_SENTINEL expectSorted',
  CLEANUP_HELPER_SOURCE: '// CLEANUP_SENTINEL cleanUpAfterTest',
  DOWNLOAD_HELPER_SOURCE: '// DOWNLOAD_SENTINEL readZip',
  MAIL_HELPER_SOURCE: '// MAIL_SENTINEL waitForEmail',
  APP_URL_HELPER_SOURCE: '// APP_URL_SENTINEL appUrl',
}))

const { writeScriptsToDisk } = await import('@server/application/pipeline/runArtifacts.js')
const { writeSpecFiles } = await import('../scriptWriter.js')
const scriptRepoMock = await import('@server/domain/testScripts/scriptRepository.js')

let runDir: string

beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-'))
})
afterEach(() => {
  fs.rmSync(runDir, { recursive: true, force: true })
})

function request() {
  return {
    captureTrace: 'off',
    captureScreenshot: 'off',
    assertionTimeout: undefined,
    variant: { id: 'var-1', baseUrl: 'https://app.test', browser: undefined },
  } as any
}
const browserConfig = { type: 'chromium', headless: true, timeout: 30000 } as any

describe('writeScriptsToDisk — emits the runtime helper companion files', () => {
  it('writes tests/shared-set.ts and tests/fixture-output.ts (the readData / fixture-output helpers)', async () => {
    const scripts = [
      { _id: 'sc-1', testCaseId: 'tc-1', name: 'Submit application', scriptCode: "import { readData } from './shared-set'" },
    ] as any

    // The function does more downstream (suite resolution, spec writes);
    // the helper writes happen early, so even if a later step throws on a
    // mock the files are already on disk. Don't let that mask the check.
    await writeScriptsToDisk(scripts, runDir, request(), browserConfig).catch(() => undefined)

    const sharedSet = path.join(runDir, 'tests', 'shared-set.ts')
    const fixtureOutput = path.join(runDir, 'tests', 'fixture-output.ts')
    expect(fs.existsSync(sharedSet)).toBe(true)
    expect(fs.readFileSync(sharedSet, 'utf-8')).toContain('SHARED_SET_SENTINEL')
    expect(fs.existsSync(fixtureOutput)).toBe(true)
    expect(fs.readFileSync(fixtureOutput, 'utf-8')).toContain('FIXTURE_OUTPUT_SENTINEL')
    // The number-check helpers ride the same seam: a replayed spec with a
    // number check imports './numbers' and fails to load without it.
    expect(fs.readFileSync(path.join(runDir, 'tests', 'numbers.ts'), 'utf-8')).toContain('NUMBER_SENTINEL')
    expect(fs.readFileSync(path.join(runDir, 'tests', 'sorting.ts'), 'utf-8')).toContain('SORT_SENTINEL')
    // So does the cleanup helper: a replayed spec that removes what it
    // created imports './cleanup'.
    expect(fs.readFileSync(path.join(runDir, 'tests', 'cleanup.ts'), 'utf-8')).toContain('CLEANUP_SENTINEL')
    // And the download helpers: the executor adds their watcher to every
    // spec, so without the file no replayed spec loads.
    expect(fs.readFileSync(path.join(runDir, 'tests', 'downloads.ts'), 'utf-8')).toContain('DOWNLOAD_SENTINEL')
    // And the email helper: a replayed spec that reads an email imports
    // './mail' and fails to load without it.
    expect(fs.readFileSync(path.join(runDir, 'tests', 'mail.ts'), 'utf-8')).toContain('MAIL_SENTINEL')
    // And the app address helper: a saved test opens the app's pages with
    // `appUrl`, imported from './app'.
    expect(fs.readFileSync(path.join(runDir, 'tests', 'app.ts'), 'utf-8')).toContain('APP_URL_SENTINEL')
  })

  it('is a no-op for an empty script list (nothing to materialize)', async () => {
    await writeScriptsToDisk([] as any, runDir, request(), browserConfig)
    expect(fs.existsSync(path.join(runDir, 'tests', 'shared-set.ts'))).toBe(false)
  })
})

describe('writeSpecFiles — only the spec files, for a folder already set up', () => {
  // A Resume that also generates adds the saved scripts it runs again
  // through this. Its folder already holds generation's config and helpers,
  // and writing those again would undo what generation wrote.
  const script = { _id: 'sc-1', testCaseId: 'tc-1', name: 'Filter by date', scriptCode: "test('Filter by date', async () => {})" } as any

  it("writes each script at its test's file, and returns its id by test name", async () => {
    const ids = await writeSpecFiles([script], runDir, new Map([['tc-1', 'tests/reports/filter-by-date.spec.ts']]))
    const written = fs.readFileSync(path.join(runDir, 'tests', 'reports', 'filter-by-date.spec.ts'), 'utf-8')
    expect(written).toContain("test('Filter by date'")
    expect(written).toContain('tc-1')
    expect([...ids]).toEqual([['Filter by date', 'sc-1']])
  })

  it('falls back to a file named after the test', async () => {
    await writeSpecFiles([script], runDir, new Map())
    expect(fs.existsSync(path.join(runDir, 'tests', 'filter-by-date.spec.ts'))).toBe(true)
  })

  it('saves the headered code back as the stored code', async () => {
    vi.mocked(scriptRepoMock.setScriptCode).mockClear()
    await writeSpecFiles([script], runDir, new Map())
    expect(scriptRepoMock.setScriptCode).toHaveBeenCalledWith('sc-1', expect.stringContaining('tc-1'))
  })

  it('leaves the config and helpers alone', async () => {
    await writeSpecFiles([script], runDir, new Map())
    expect(fs.existsSync(path.join(runDir, 'playwright.config.ts'))).toBe(false)
    expect(fs.existsSync(path.join(runDir, 'tests', 'shared-set.ts'))).toBe(false)
  })
})
