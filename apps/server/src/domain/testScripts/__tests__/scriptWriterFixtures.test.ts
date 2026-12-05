/**
 * writeScriptsToDisk fixture-materialization tests.
 *
 * The replay path once wrote a config with no sign-in step in it —
 * auth-required replays failed with ENOENT on `.auth/<role>.json` because
 * the sign-in never executed.
 *
 * Now `writeScriptsToDisk`:
 *   - materializes each fixture spec into `tests/_fixtures/<role>.spec.ts`
 *     using the sanitized `fixtureFilename(role)` helper,
 *   - emits `tests/totp.ts` so fixture imports of `../totp` resolve.
 *
 * and `writeRunStepConfig` names the sign-in steps the scripts need.
 *
 * These tests use a temp dir + heavy mocking of Mongoose to avoid
 * standing up a real Mongo. The contract verified is the on-disk
 * shape after `writeScriptsToDisk` returns.
 *
 * Lives under `domain/testScripts/__tests__/` (moved from
 * `application/pipeline/__tests__/`) to track the file it
 * exercises.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

const fixtureRows: Array<{ _id: string; role?: string; file?: string; type: 'fixture'; stateId?: string; dependencies?: string[]; deletedPrerequisites?: Array<{ stateId: string; name: string }> }> = []
const fixtureScriptRows: Array<{ _id: string; testCaseId: string; scriptCode: string; name: string }> = []

vi.mock('@server/application/fixtures/service.js', async (importOriginal) => {
  // Pull the real materializeFixtureSpecs so we exercise its actual
  // disk writes — the test asserts on the on-disk shape. Only
  // override getFixturePlans so we can drive what the function sees
  // without standing up Mongo.
  const actual = await importOriginal<typeof import('@server/application/fixtures/service.js')>()
  return {
    ...actual,
    getFixturePlans: vi.fn(async (_variantId: string) => fixtureRows),
  }
})

// Stub the scriptRepository so we don't touch Mongo.
// scriptWriter.ts calls into the repo (not the model directly), and
// fixtures/service.ts also routes its TestScript reads through the repo.
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findScriptNameIndexForVariant: vi.fn(async () => []),
  applyLinterScriptCode: vi.fn(async () => false),
  setScriptCode: vi.fn(async () => {}),
  findByTestCaseIds: vi.fn(async (testCaseIds: string[]) =>
    fixtureScriptRows.filter(s => testCaseIds.includes(s.testCaseId)),
  ),
}))

vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: {
    findByIds: vi.fn(async () => []),
    findProvidersForVariant: vi.fn(async () => []),
    findProvidersWithDependents: vi.fn(async () => ({ providers: [], dependents: [] })),
  },
}))

vi.mock('@server/domain/testScripts/provenanceHeader.js', () => ({
  ensureProvenanceHeader: (code: string, _id: string) => code,
  extractTestCaseIdFromHeader: () => null,
}))

// Per-test overrides for the TestRun / TestSuite lookups that scriptWriter
// now performs to resolve the suite-describe wrapper. Default returns null
// so non-suite-aware tests keep their previous behavior.
let mockRun: { _id?: string; testSuiteId?: string } | null = null
let mockSuite: { _id?: string; name?: string; [field: string]: unknown } | null = null
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findById: vi.fn(async (_runId: string) => mockRun),
}))
vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({
  findById: vi.fn(async (_suiteId: string) => mockSuite),
}))

const { writeScriptsToDisk, writeRunStepConfig } = await import('@server/application/pipeline/runArtifacts.js')
const { runOutputDir } = await import('@server/infrastructure/playwright/runFolderNames.js')
const { resultKeyOf } = await import('@server/infrastructure/playwright/resultKey.js')

let runDir: string

beforeEach(() => {
  fixtureRows.length = 0
  fixtureScriptRows.length = 0
  mockRun = null
  mockSuite = null
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-'))
  // Pre-create tests/ so the implementation's later writeFileSync
  // calls land in an existing folder (matching the orchestrator's
  // scaffold behavior).
  fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
})

afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

function makeRequest() {
  return {
    id: 'run-1',
    applicationId: 'app-1',
    targetUrl: 'https://example.com',
    variant: {
      id: 'v-1',
      name: 'Production',
      baseUrl: 'https://example.com',
      status: 'production',
      browser: {},
    } as any,
    objectName: '',
    fields: [],
    relativePath: '',
    categories: { search: true } as any,
  } as any
}

const browserConfig = { type: 'chromium' as const, headless: true, timeout: 30000 }

describe('writeScriptsToDisk — fixture materialization', () => {
  it('emits tests/totp.ts when fixtures exist (so fixture imports resolve)', async () => {
    fixtureRows.push({ _id: 'fix-1', role: 'admin', file: 'tests/_fixtures/login-as-admin.spec.ts', type: 'fixture' })
    fixtureScriptRows.push({
      _id: 'fs-1',
      testCaseId: 'fix-1',
      scriptCode: "import { test } from '@playwright/test'\ntest('login', async () => {})\n",
      name: 'Login as admin',
    })
    const userScript = {
      _id: 'us-1',
      testCaseId: 'tc-1',
      scriptCode: "import { test } from '@playwright/test'\ntest('user-test', async () => {})\n",
      name: 'user-test',
      variantId: 'v-1',
    } as any

    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)

    const totpPath = path.join(runDir, 'tests', 'totp.ts')
    expect(fs.existsSync(totpPath)).toBe(true)
    const totpContent = fs.readFileSync(totpPath, 'utf-8')
    // The TOTP_HELPER_SOURCE exports assertCredentialEnv; if Copilot's
    // concern is real (fixture imports fail at module-load), this
    // file presence is the load-bearing signal.
    expect(totpContent.length).toBeGreaterThan(0)
  })

  it('leaves out a setup step a deleted prerequisite test cut off, directly or through another (ADR 0041)', async () => {
    // "Set up an active employee" lost its link to a deleted test and
    // carries the note; "Set up a leave request" needs it. The sign-in
    // step they both link to is written as usual.
    fixtureRows.push(
      { _id: 'fix-admin', role: 'admin', file: 'tests/_fixtures/login-as-admin.spec.ts', type: 'fixture' },
      { _id: 'fix-active', role: 'admin', stateId: 'employee:active', dependencies: ['fix-admin'], deletedPrerequisites: [{ stateId: 'employee:exists', name: 'Create an employee' }], file: 'tests/_fixtures/employee-active.spec.ts', type: 'fixture' },
      { _id: 'fix-leave', role: 'admin', stateId: 'leave:pending', dependencies: ['fix-admin', 'fix-active'], file: 'tests/_fixtures/leave-pending.spec.ts', type: 'fixture' },
    )
    for (const id of ['fix-admin', 'fix-active', 'fix-leave']) {
      fixtureScriptRows.push({ _id: `fs-${id}`, testCaseId: id, scriptCode: "import { test } from '@playwright/test'\ntest('x', async () => {})\n", name: id })
    }
    const userScript = { _id: 'us-1', testCaseId: 'tc-1', scriptCode: "test('user-test', async () => {})\n", name: 'user-test', variantId: 'v-1' } as any

    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)

    expect(fs.existsSync(path.join(runDir, 'tests/_fixtures/login-as-admin.spec.ts'))).toBe(true)
    expect(fs.existsSync(path.join(runDir, 'tests/_fixtures/employee-active.spec.ts'))).toBe(false)
    expect(fs.existsSync(path.join(runDir, 'tests/_fixtures/leave-pending.spec.ts'))).toBe(false)
  })

  it('does NOT emit totp.ts when there are no fixtures (avoids cluttering replay-only runs)', async () => {
    // No fixtureRows / fixtureScriptRows pushed.
    const userScript = {
      _id: 'us-1',
      testCaseId: 'tc-1',
      scriptCode: "test('user-test', async () => {})\n",
      name: 'user-test',
      variantId: 'v-1',
    } as any

    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)

    expect(fs.existsSync(path.join(runDir, 'tests', 'totp.ts'))).toBe(false)
  })

  it('rewrites a wrong-depth shared-set import to match the spec location', async () => {
    // The stored script carries `../shared-set` but lands FLAT in tests/
    // (no declared file → tests/<name>.spec.ts). `../shared-set` resolves
    // above tests/ to a missing file, so Playwright fails to load it and
    // silently collects 0 tests. writeScriptsToDisk must normalize it.
    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode:
        "import { readData } from '../shared-set'\n" +
        "import { test, expect } from '@playwright/test'\n" +
        "test('data-driven', async () => {\n  const row = await readData('s')\n})\n",
      name: 'data-driven', variantId: 'v-1',
    } as any

    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)

    const specPath = path.join(runDir, 'tests', 'data-driven.spec.ts')
    expect(fs.existsSync(specPath)).toBe(true)
    const written = fs.readFileSync(specPath, 'utf-8')
    expect(written).toContain("from './shared-set'")
    expect(written).not.toContain("from '../shared-set'")
  })

  it('materializes fixture specs at the testCase.file path when declared', async () => {
    fixtureRows.push({
      _id: 'fix-1',
      role: 'admin',
      file: 'tests/_fixtures/login-as-admin.spec.ts',
      type: 'fixture',
    })
    fixtureScriptRows.push({
      _id: 'fs-1',
      testCaseId: 'fix-1',
      scriptCode: "test('Login as admin', async () => {})\n",
      name: 'Login as admin',
    })
    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode: "test('x', async () => {})\n",
      name: 'x', variantId: 'v-1',
    } as any

    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)

    const fixturePath = path.join(runDir, 'tests', '_fixtures', 'login-as-admin.spec.ts')
    expect(fs.existsSync(fixturePath)).toBe(true)
  })

  it('rejects an absolute testCase.file path and falls back to the safe role-derived path', async () => {
    // Path-traversal attempt: an absolute path attempting to write
    // outside the run dir. Use a unique path under os.tmpdir() so the
    // test is deterministic across environments — the prior version
    // used /etc or C:\evil which could pre-exist or vary by platform.
    const malicious = path.join(os.tmpdir(), `pt-defense-${Date.now()}-${Math.random().toString(36).slice(2)}.spec.ts`)
    expect(fs.existsSync(malicious)).toBe(false) // sanity: target does not exist before
    fixtureRows.push({ _id: 'fix-1', role: 'admin', file: malicious, type: 'fixture' })
    fixtureScriptRows.push({
      _id: 'fs-1', testCaseId: 'fix-1',
      scriptCode: "test('admin', async () => {})\n",
      name: 'admin',
    })
    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode: "test('x', async () => {})\n",
      name: 'x', variantId: 'v-1',
    } as any

    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)

    // Must NOT have written to the absolute target.
    expect(fs.existsSync(malicious)).toBe(false)
    // Must HAVE written under tests/_fixtures/ via the safe fallback.
    const safeFallback = path.join(runDir, 'tests', '_fixtures', 'admin.spec.ts')
    expect(fs.existsSync(safeFallback)).toBe(true)
  })

  it('rejects a `..` traversal in testCase.file and falls back to safe path', async () => {
    // `tests/_fixtures/../../../escape.spec.ts` resolves to:
    //   runDir/tests/_fixtures/../../../escape.spec.ts
    //   = runDir + (.._fixtures /.. = tests /.. = runDir /.. = parent)
    //   = parent-of-runDir/escape.spec.ts
    // (An earlier assertion used 3 levels up, which doesn't match the
    // actual resolved target.)
    fixtureRows.push({
      _id: 'fix-1',
      role: 'admin',
      file: 'tests/_fixtures/../../../escape.spec.ts',
      type: 'fixture',
    })
    fixtureScriptRows.push({
      _id: 'fs-1', testCaseId: 'fix-1',
      scriptCode: "test('admin', async () => {})\n",
      name: 'admin',
    })
    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode: "test('x', async () => {})\n",
      name: 'x', variantId: 'v-1',
    } as any

    // Compute the actual resolved escape target for assertion accuracy.
    const escapeAttempt = path.resolve(runDir, 'tests', '_fixtures', '..', '..', '..', 'escape.spec.ts')
    // Sanity: the path is genuinely outside runDir.
    expect(escapeAttempt.startsWith(runDir + path.sep)).toBe(false)
    expect(fs.existsSync(escapeAttempt)).toBe(false) // before

    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)

    // After: still doesn't exist — the traversal was rejected.
    expect(fs.existsSync(escapeAttempt)).toBe(false)
    // Safe fallback exists.
    expect(fs.existsSync(path.join(runDir, 'tests', '_fixtures', 'admin.spec.ts'))).toBe(true)
  })

  it('rejects testCase.file pointing at the _fixtures directory itself (not a file path)', async () => {
    // `candidatePath === fixturesRootResolved`
    // used to be allowed. existsSync would return true on the
    // directory and skip the write — fixture never materialized,
    // ENOENT at runtime. Strict subset check now rejects directory
    // paths and falls back to the safe role-derived spec path.
    fixtureRows.push({ _id: 'fix-1', role: 'admin', file: 'tests/_fixtures', type: 'fixture' })
    fixtureScriptRows.push({
      _id: 'fs-1', testCaseId: 'fix-1',
      scriptCode: "test('admin', async () => {})\n",
      name: 'admin',
    })
    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode: "test('x', async () => {})\n",
      name: 'x', variantId: 'v-1',
    } as any

    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)

    // Fixture WAS materialized — under the safe role-derived path,
    // not silently skipped because of a directory match.
    expect(fs.existsSync(path.join(runDir, 'tests', '_fixtures', 'admin.spec.ts'))).toBe(true)
  })

  it('falls back to fixtureFilename(role) — sanitized — when testCase.file is missing', async () => {
    // Role contains characters that, used raw, could escape _fixtures/.
    // librarySelector.fixtureFilename should sanitize this.
    fixtureRows.push({ _id: 'fix-1', role: '../../etc/passwd', type: 'fixture' })
    fixtureScriptRows.push({
      _id: 'fs-1', testCaseId: 'fix-1',
      scriptCode: "test('evil', async () => {})\n",
      name: 'evil',
    })
    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode: "test('x', async () => {})\n",
      name: 'x', variantId: 'v-1',
    } as any

    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)

    // No file should exist outside tests/_fixtures/.
    const escapeAttempt1 = path.join(runDir, '..', 'etc', 'passwd.spec.ts')
    const escapeAttempt2 = path.join(runDir, 'tests', '..', '..', 'etc', 'passwd.spec.ts')
    expect(fs.existsSync(escapeAttempt1)).toBe(false)
    expect(fs.existsSync(escapeAttempt2)).toBe(false)
    // Some sanitized file should exist under tests/_fixtures/.
    const fixturesDir = path.join(runDir, 'tests', '_fixtures')
    if (fs.existsSync(fixturesDir)) {
      const files = fs.readdirSync(fixturesDir)
      expect(files.length).toBe(1)
      // librarySelector.fixtureFilename strips non-alphanumeric chars
      // and replaces with hyphens; the resulting name should be safe.
      expect(files[0]).toMatch(/^[a-z0-9-]+\.spec\.ts$/)
    }
  })

  it('the run step\'s config signs in for a script that opens a sign-in step\'s session', async () => {
    fixtureRows.push({ _id: 'fix-1', role: 'admin', file: 'tests/_fixtures/login-as-admin.spec.ts', type: 'fixture' })
    fixtureScriptRows.push({
      _id: 'fs-1', testCaseId: 'fix-1',
      scriptCode: "test('login', async () => {})\n",
      name: 'login',
    })
    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode: "test.use({ storageState: '.auth/admin.json' })\ntest('x', async () => {})\n",
      name: 'x', variantId: 'v-1',
    } as any

    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)
    await writeRunStepConfig(runDir, makeRequest(), browserConfig)

    const cfg = fs.readFileSync(path.join(runDir, 'playwright.config.ts'), 'utf-8')
    expect(cfg).toContain("name: 'Chromium · Sign in as admin'")
    expect(cfg).toContain("name: 'Chromium · Signed in as admin'")
    expect(cfg).toContain("dependencies: ['Chromium · Sign in as admin']")
  })

  it('the run step\'s config signs in to nothing for a script that needs no sign-in, though the variant has a sign-in step', async () => {
    fixtureRows.push({ _id: 'fix-1', role: 'admin', file: 'tests/_fixtures/login-as-admin.spec.ts', type: 'fixture' })
    fixtureScriptRows.push({
      _id: 'fs-1', testCaseId: 'fix-1',
      scriptCode: "test('login', async () => {})\n",
      name: 'login',
    })
    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode: "test('x', async () => {})\n",
      name: 'x', variantId: 'v-1',
    } as any

    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)

    await writeRunStepConfig(runDir, makeRequest(), browserConfig)
    const cfg = fs.readFileSync(path.join(runDir, 'playwright.config.ts'), 'utf-8')
    expect(cfg).not.toContain('Sign in as')
    expect(cfg).not.toContain('dependencies:')
  })

  it('removes a stale .auth/ directory at run start (defense in depth)', async () => {
    // Pre-seed .auth/ to simulate leftover state from a prior run. Sign-in
    // state is saved in the run's output folder.
    const authDir = path.join(runOutputDir(runDir), '.auth')
    fs.mkdirSync(authDir, { recursive: true })
    fs.writeFileSync(path.join(authDir, 'admin.json'), '{"stale":"data"}')
    expect(fs.existsSync(path.join(authDir, 'admin.json'))).toBe(true)

    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode: "test('x', async () => {})\n",
      name: 'x', variantId: 'v-1',
    } as any
    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)

    // .auth/ should have been nuked. (Whether the fixture writes a
    // fresh one is the runtime concern, out of scope for this unit
    // test which doesn't actually run Playwright.)
    expect(fs.existsSync(path.join(authDir, 'admin.json'))).toBe(false)
  })
})

describe('writeRunStepConfig — browser propagation to playwright.config', () => {
  // Regression guard: the replay path once called
  // `generatePlaywrightConfig` without forwarding `browserConfig.type`,
  // so selecting Firefox / WebKit in a replay template had no runtime
  // effect — the generated config always emitted the chromium project.
  it('forwards browserConfig.type=firefox into the generated playwright.config', async () => {
    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode: "test('x', async () => {})\n",
      name: 'x', variantId: 'v-1',
    } as any
    await writeScriptsToDisk(
      [userScript],
      runDir,
      makeRequest(),
      { type: 'firefox', headless: true, timeout: 30000 },
    )
    await writeRunStepConfig(runDir, makeRequest(), { type: 'firefox', headless: true, timeout: 30000 })
    const cfg = fs.readFileSync(path.join(runDir, 'playwright.config.ts'), 'utf-8')
    expect(cfg).toContain(`name: 'Firefox'`)
    expect(cfg).toContain(`devices['Desktop Firefox']`)
    expect(cfg).not.toContain(`devices['Desktop Chrome']`)
  })

  it('forwards browserConfig.type=webkit into the generated playwright.config', async () => {
    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode: "test('x', async () => {})\n",
      name: 'x', variantId: 'v-1',
    } as any
    await writeScriptsToDisk(
      [userScript],
      runDir,
      makeRequest(),
      { type: 'webkit', headless: true, timeout: 30000 },
    )
    await writeRunStepConfig(runDir, makeRequest(), { type: 'webkit', headless: true, timeout: 30000 })
    const cfg = fs.readFileSync(path.join(runDir, 'playwright.config.ts'), 'utf-8')
    expect(cfg).toContain(`name: 'WebKit'`)
    expect(cfg).toContain(`devices['Desktop Safari']`)
  })
})

describe('writeScriptsToDisk — suite-name `test.describe` wrapper', () => {
  // The Playwright HTML report groups by suite. With no `test.describe(…)`
  // wrapper the report shows tests under an "<anonymous>" suite node.
  // When a run is launched from a user-created Test Suite, we wrap each
  // generated spec in `test.describe('<suite-name>', () => { … })` so
  // the report tree adopts the suite's actual name.
  it('wraps the test body in `test.describe` when the run has a testSuiteId', async () => {
    mockRun = { _id: 'run-1', testSuiteId: 'suite-1' }
    mockSuite = { _id: 'suite-1', name: 'Smoke Suite' }
    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode: "import { test, expect } from '@playwright/test';\n\ntest('foo', async ({ page }) => {\n  await page.goto('/');\n});\n",
      name: 'foo', variantId: 'v-1',
    } as any
    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)

    const written = fs.readFileSync(path.join(runDir, 'tests', 'foo.spec.ts'), 'utf-8')
    expect(written).toContain(`test.describe('Smoke Suite', () => {`)
    // Imports stay at file scope, NOT indented inside the describe block.
    expect(written).toMatch(/^import \{ test, expect \} from '@playwright\/test';/m)
    // Each test() call is indented inside the describe wrapper.
    expect(written).toMatch(/^  test\('foo'/m)
    expect(written.trimEnd().endsWith('});')).toBe(true)
  })

  it('does NOT wrap when the run has no testSuiteId (preserves bare `test()` for non-suite runs)', async () => {
    // mockRun stays null — no persisted run lookup means no suite resolution.
    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode: "import { test } from '@playwright/test';\n\ntest('foo', async () => {});\n",
      name: 'foo', variantId: 'v-1',
    } as any
    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)
    const written = fs.readFileSync(path.join(runDir, 'tests', 'foo.spec.ts'), 'utf-8')
    expect(written).not.toContain('test.describe(')
  })

  it('does NOT double-wrap a script that already contains a `test.describe(…)` block', async () => {
    mockRun = { _id: 'run-1', testSuiteId: 'suite-1' }
    mockSuite = { _id: 'suite-1', name: 'Smoke Suite' }
    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode: "import { test } from '@playwright/test';\n\ntest.describe('Inner', () => {\n  test('foo', async () => {});\n});\n",
      name: 'foo', variantId: 'v-1',
    } as any
    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)
    const written = fs.readFileSync(path.join(runDir, 'tests', 'foo.spec.ts'), 'utf-8')
    // Source already had a describe — leave alone.
    expect(written).not.toContain(`test.describe('Smoke Suite'`)
    expect(written).toContain(`test.describe('Inner'`)
  })

  it('escapes single quotes in suite names so the emitted describe-arg stays valid JS', async () => {
    mockRun = { _id: 'run-1', testSuiteId: 'suite-1' }
    mockSuite = { _id: 'suite-1', name: "Jane's Suite" }
    const userScript = {
      _id: 'us-1', testCaseId: 'tc-1',
      scriptCode: "import { test } from '@playwright/test';\n\ntest('foo', async () => {});\n",
      name: 'foo', variantId: 'v-1',
    } as any
    await writeScriptsToDisk([userScript], runDir, makeRequest(), browserConfig)
    const written = fs.readFileSync(path.join(runDir, 'tests', 'foo.spec.ts'), 'utf-8')
    expect(written).toContain(`test.describe('Jane\\'s Suite'`)
  })
})

describe('writeScriptsToDisk — which script each result belongs to', () => {
  const script = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    _id: `us-${id}`, testCaseId: `tc-${id}`, name, variantId: 'v-1',
    scriptCode: `import { test } from '@playwright/test';\n\ntest('${name}', async () => {});\n`, ...extra,
  })

  // A skip-rest suite runs its members from one bundled file, so the file
  // alone can't tell them apart: each is keyed by that file and its title.
  it("keys each member of a skip-rest suite's one bundled file by that file and its own title", async () => {
    mockRun = { _id: 'run-1', testSuiteId: 'suite-1' }
    mockSuite = { _id: 'suite-1', name: 'Checkout flow', isWorkflow: true, onMemberFailure: 'skip-rest', testCaseIds: ['tc-1', 'tc-2'] }
    const result = await writeScriptsToDisk([script('1', 'Add to cart'), script('2', 'Pay')] as any, runDir, makeRequest(), browserConfig)
    expect([...result.scriptIdByKey]).toEqual([
      [resultKeyOf('tests/checkout-flow.workflow.spec.ts', 'Add to cart'), 'us-1'],
      [resultKeyOf('tests/checkout-flow.workflow.spec.ts', 'Pay'), 'us-2'],
    ])
  })

  it('keys each script by its file and title', async () => {
    const result = await writeScriptsToDisk([script('1', 'Search'), script('2', 'greet')] as any, runDir, makeRequest(), browserConfig)
    expect(new Map(result.scriptIdByKey)).toEqual(new Map([
      [resultKeyOf('tests/search.spec.ts', 'Search'), 'us-1'],
      [resultKeyOf('tests/greet.spec.ts', 'greet'), 'us-2'],
    ]))
  })
})
