/**
 * A replay's capture-knob tests.
 *
 * The original bug lived in the replay path's inline mapping from
 * `request.captureTrace` to Playwright's `trace` value: the default
 * branch emitted `'on-first-retry'` instead of `'retain-on-failure'`.
 * Because the replay path wrote its own config (NOT through the
 * orchestrator's AI-mode scaffold, which had the right default), a
 * ReplayTemplate with the default `captureTrace = 'on-failure'` setting
 * silently produced traces only on a retry — and retries default to 0.
 *
 * These tests assert the EMITTED `playwright.config.ts` text — not the
 * helper return value, not the field read on the request — because that
 * is the layer where the bug shipped. A test at any higher layer would
 * have passed.
 *
 * Sibling file `scriptWriterFixtures.test.ts` mocks the same surfaces;
 * we re-use the pattern verbatim so the two test files are minimal
 * variations of each other.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

vi.mock('@server/application/fixtures/service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/fixtures/service.js')>()
  return {
    ...actual,
    getFixturePlans: vi.fn(async (_variantId: string) => []),
  }
})

vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  findScriptNameIndexForVariant: vi.fn(async () => []),
  applyLinterScriptCode: vi.fn(async () => false),
  setScriptCode: vi.fn(async () => {}),
  findByTestCaseIds: vi.fn(async () => []),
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

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findById: vi.fn(async () => null),
}))
vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({
  findById: vi.fn(async () => null),
}))

const { writeScriptsToDisk, writeRunStepConfig } = await import('@server/application/pipeline/runArtifacts.js')

let runDir: string

beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-'))
  fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
})

afterEach(() => {
  try { fs.rmSync(runDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

const browserConfig = { type: 'chromium' as const, headless: true, timeout: 30000 }

const userScript = {
  _id: 'us-1',
  testCaseId: 'tc-1',
  scriptCode: "import { test } from '@playwright/test'\ntest('x', async () => {})\n",
  name: 'x',
  variantId: 'v-1',
} as any

function makeRequest(overrides: Record<string, unknown> = {}) {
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
    ...overrides,
  } as any
}

/** A replay's folder as it is when its run step starts. */
async function writeReplay(request: ReturnType<typeof makeRequest>): Promise<void> {
  await writeScriptsToDisk([userScript], runDir, request, browserConfig)
  await writeRunStepConfig(runDir, request, browserConfig)
}

async function readEmittedConfig(): Promise<string> {
  return fs.readFileSync(path.join(runDir, 'playwright.config.ts'), 'utf-8')
}

describe('a replay’s config — captureTrace round-trip', () => {
  it("captureTrace='off' emits trace: 'off' in the playwright.config", async () => {
    await writeReplay(makeRequest({ captureTrace: 'off' }))
    const cfg = await readEmittedConfig()
    expect(cfg).toContain(`trace: 'off'`)
  })

  it("captureTrace='on-failure' emits trace: 'retain-on-failure' (regression for the original bug)", async () => {
    // The original bug: the replay path's inline mapping had the wrong
    // default branch (`'on-first-retry'`). With `captureTrace: 'on-failure'`
    // (the ReplayTemplate schema default) the emitted config would silently
    // emit `trace: 'on-first-retry'` and — because retries default to 0 in
    // the generated config — never actually capture a trace on failure.
    // Pin both the right value AND the absence of the bug value here.
    await writeReplay(makeRequest({ captureTrace: 'on-failure' }))
    const cfg = await readEmittedConfig()
    expect(cfg).toContain(`trace: 'retain-on-failure'`)
    expect(cfg).not.toContain(`trace: 'on-first-retry'`)
  })

  it("captureTrace='always' emits trace: 'on' in the playwright.config", async () => {
    await writeReplay(makeRequest({ captureTrace: 'always' }))
    const cfg = await readEmittedConfig()
    expect(cfg).toContain(`trace: 'on'`)
  })
})

describe('a replay’s config — captureScreenshot round-trip', () => {
  it("captureScreenshot='off' emits screenshot: 'off'", async () => {
    await writeReplay(makeRequest({ captureScreenshot: 'off' }))
    const cfg = await readEmittedConfig()
    expect(cfg).toContain(`screenshot: 'off'`)
  })

  it("captureScreenshot='on-failure' emits screenshot: 'only-on-failure'", async () => {
    await writeReplay(makeRequest({ captureScreenshot: 'on-failure' }))
    const cfg = await readEmittedConfig()
    expect(cfg).toContain(`screenshot: 'only-on-failure'`)
  })

  it("captureScreenshot='always' emits screenshot: 'on'", async () => {
    await writeReplay(makeRequest({ captureScreenshot: 'always' }))
    const cfg = await readEmittedConfig()
    expect(cfg).toContain(`screenshot: 'on'`)
  })
})

describe('a replay’s config — both knobs unset preserves prior defaults', () => {
  it("emits trace: 'retain-on-failure' AND screenshot: 'only-on-failure' when neither knob is set on the request", async () => {
    // Legacy callers + the buildReplayRequest fallback path may surface
    // a request with neither field set. The shared mapping fallback
    // must preserve the previous always-on-failure behavior so existing
    // runs don't regress.
    await writeReplay(makeRequest())
    const cfg = await readEmittedConfig()
    expect(cfg).toContain(`trace: 'retain-on-failure'`)
    expect(cfg).toContain(`screenshot: 'only-on-failure'`)
  })
})

describe('a replay’s config — assertionTimeout round-trip', () => {
  // The replay-path writer must thread `request.assertionTimeout`
  // through to `generatePlaywrightConfig` as `expectTimeout` so the
  // operator's chosen value lands in the rendered
  // `playwright.config.ts`. Without this, the value would be set on
  // the ReplayTemplate but never reach the runtime — Playwright's
  // built-in 5000ms default would silently win on every replay.
  //
  // Same end-to-end shape as the captureTrace/captureScreenshot
  // tests above: assert the EMITTED config text, not the helper
  // return value. The bug surface is the rendered file.
  it('emits expect: { timeout: N } when request.assertionTimeout is set', async () => {
    await writeReplay(makeRequest({ assertionTimeout: 12500 }))
    const cfg = await readEmittedConfig()
    expect(cfg).toContain('expect: { timeout: 12500 }')
  })

  it('omits the expect block entirely when request.assertionTimeout is undefined (legacy / CI path)', async () => {
    // The CI trigger path (`buildReplayRequest`) leaves
    // `assertionTimeout` undefined deliberately — see the comment
    // in that file. A lean read of a ReplayTemplate saved before this
    // setting existed also surfaces undefined. Both must collapse to
    // "no expect block" so Playwright's built-in 5000ms default
    // applies — matching the old runtime behavior byte-for-byte.
    await writeReplay(makeRequest())
    const cfg = await readEmittedConfig()
    expect(cfg).not.toContain('expect: { timeout:')
  })

  it('rounds-trips a small assertionTimeout verbatim — no clamping at this layer', async () => {
    // The dialog layer enforces the [1000, 60000] UI range; the
    // backend writer trusts the request and renders the value
    // verbatim. A 1500ms value should land in the rendered config
    // unchanged. (The configGenerator's defensive guard only kicks
    // in for <=0 — see configGenerator.expectTimeout.test.ts.)
    await writeReplay(makeRequest({ assertionTimeout: 1500 }))
    const cfg = await readEmittedConfig()
    expect(cfg).toContain('expect: { timeout: 1500 }')
  })
})
