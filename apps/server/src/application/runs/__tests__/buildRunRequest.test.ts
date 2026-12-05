/**
 * buildRunRequest — pure-logic tests for the templateId-only trigger
 * input → TestRunRequest translator.
 *
 * Mocks four repo lookups (runTemplate, variant, application, suite)
 * at module boundaries so no Mongoose models or network calls are
 * needed. Each test exercises a specific code path in buildRunRequest.
 *
 * Replaces buildReplayRequest.test.ts (which tested the old
 * variantId-based input shape). Both that test and buildReplayRequest.ts
 * were later deleted — the scheduler-dispatcher path had long since
 * moved to this builder, leaving the old one dead code that still
 * carried the hardcoded 5000ms timeout this codebase was removing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  findTemplate: vi.fn<(...a: unknown[]) => unknown>(),
  findVariant: vi.fn<(...a: unknown[]) => unknown>(),
  findApp: vi.fn<(...a: unknown[]) => unknown>(),
  findSuite: vi.fn<(...a: unknown[]) => unknown>(),
  findIdsByApplication: vi.fn<(...a: unknown[]) => unknown>(),
  findIdsByVariant: vi.fn<(...a: unknown[]) => unknown>(),
  filterIdsInApplication: vi.fn<(...a: unknown[]) => unknown>(),
}))

vi.mock('@server/domain/runTemplates/runTemplateRepository.js', () => ({
  findById: (...args: unknown[]) => hoisted.findTemplate(...args),
  listByWorkspace: vi.fn(),
  create: vi.fn(),
  updateOneByIdInWorkspace: vi.fn(),
  deleteOneByIdInWorkspace: vi.fn(),
  findOneByIdInWorkspace: vi.fn(),
}))
vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findById: (...args: unknown[]) => hoisted.findVariant(...args),
  findWorkspaceIdById: vi.fn(),
}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findById: (...args: unknown[]) => hoisted.findApp(...args),
}))
vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({
  findById: (...args: unknown[]) => hoisted.findSuite(...args),
}))
// Per-run picks are tenancy-filtered before they reach the
// request. Mocked so these tests can assert BOTH what was passed to the
// filter and what the builder did with its answer.
vi.mock('@server/domain/candidateTests/candidateTestRepository.js', () => ({
  filterIdsInApplication: (...args: unknown[]) => hoisted.filterIdsInApplication(...args),
}))
// testCaseRepo: "All tests" resolves to the template's variant's tests
// (`findIdsByVariant`); a list of named tests is checked against the app
// (`findIdsByApplication` with `among`).
vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: {
    findIdsByApplication: (...args: unknown[]) => hoisted.findIdsByApplication(...args),
    findIdsByVariant: (...args: unknown[]) => hoisted.findIdsByVariant(...args),
  },
}))
// validateCallbackUrl is a pure helper — use the real implementation
// so URL validation is tested end-to-end.

import {
  buildRunRequest,
  TriggerInputError,
  REMOVED_TRIGGER_FIELDS,
  targetUrlProblem,
  type TriggerInput,
} from '@server/application/runs/buildRunRequest.js'
import { DEFAULT_PLAYWRIGHT_TIMEOUT_MS } from '@server/domain/runTemplates/timeoutDefaults.js'

// ── Shared fixture data ────────────────────────────────────────────────

const VARIANT = {
  _id: 'v-1',
  workspaceId: 'ws-1',
  applicationId: 'app-1',
  name: 'Prod',
  baseUrl: 'https://example.com',
  status: 'live' as const,
  pathPrefix: '',
  browser: { timezone: 'UTC' },
}
const APP = { _id: 'app-1', name: 'Demo', workspaceId: 'ws-1' }

const REPLAY_TPL = {
  _id: 'tpl-replay',
  kind: 'replay' as const,
  workspaceId: 'ws-1',
  variantId: 'v-1',
  applicationId: 'app-1',
  name: 'Default Replay',
  isDefault: true,
  browser: 'chromium' as const,
  playwrightTimeout: 10000,
  captureTrace: 'on-failure' as const,
  logLevel: 'info' as const,
  testDataMode: 'off' as const,
  healOnFailure: false,
}
const GEN_TPL = {
  _id: 'tpl-gen',
  kind: 'generation' as const,
  workspaceId: 'ws-1',
  variantId: 'v-1',
  applicationId: 'app-1',
  name: 'Default Generation',
  isDefault: true,
  playwrightTimeout: 5000,
  aiInstructions: 'Test all critical flows',
  maxTestCases: 5,
  phases: ['plan', 'generate', 'execute', 'heal'] as const,
  captureTrace: 'on-failure' as const,
  logLevel: 'info' as const,
  testDataMode: 'off' as const,
  stabilityExpectation: 'established' as const,
}
const RESUME_TPL = {
  _id: 'tpl-resume',
  kind: 'resume' as const,
  workspaceId: 'ws-1',
  variantId: 'v-1',
  applicationId: 'app-1',
  name: 'Default Resume',
  isDefault: true,
  playwrightTimeout: 5000,
  phaseFilter: ['generate', 'execute'] as const,
  captureTrace: 'on-failure' as const,
  logLevel: 'info' as const,
  testDataMode: 'off' as const,
}

beforeEach(() => {
  hoisted.findTemplate.mockReset()
  hoisted.findVariant.mockReset().mockResolvedValue(VARIANT)
  hoisted.findApp.mockReset().mockResolvedValue(APP)
  hoisted.findSuite.mockReset()
  // Default to a populated application so the existing replay-kind tests
  // (which exercise the `__all__` path implicitly via REPLAY_TPL's absent
  // suiteId / testCaseIds) keep passing. Individual tests can override to
  // exercise the empty-application 400 path.
  // Asked about a template's own list, every id still exists unless a test
  // says otherwise.
  hoisted.findIdsByApplication.mockReset().mockImplementation(
    async (_app: unknown, among?: unknown) => [...((among as string[] | undefined) ?? [])],
  )
  hoisted.findIdsByVariant.mockReset().mockResolvedValue(['tc-a', 'tc-b', 'tc-c'])
  // Default: every pick passes the scope check. Tests that care about
  // filtering override this.
  hoisted.filterIdsInApplication.mockReset().mockImplementation(
    async (ids: unknown) => [...(ids as string[])],
  )
})

// ── REMOVED_TRIGGER_FIELDS coverage ───────────────────────────────────

describe('REMOVED_TRIGGER_FIELDS', () => {
  it('includes all expected deprecated fields', () => {
    const expected = [
      'variantId', 'suiteId', 'testCaseIds', 'browser', 'browserType',
      'headless', 'captureTrace', 'captureScreenshot', 'captureVideo', 'healOnFailure',
      'logLevel', 'testDataMode',
    ]
    for (const field of expected) {
      expect(REMOVED_TRIGGER_FIELDS).toContain(field)
    }
  })
})

// ── Error paths ────────────────────────────────────────────────────────

describe('buildRunRequest — error paths', () => {
  it('throws TriggerInputError(400) when templateId is missing', async () => {
    await expect(buildRunRequest('run-x', { templateId: '' }))
      .rejects.toMatchObject({ httpStatus: 400 })
  })

  it('throws TriggerInputError(404) when template is not found', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(null)
    await expect(buildRunRequest('run-x', { templateId: 'missing' }))
      .rejects.toMatchObject({ httpStatus: 404 })
  })

  it('throws TriggerInputError(410) when template is orphaned (no variantId)', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, variantId: null })
    await expect(buildRunRequest('run-x', { templateId: 'tpl-replay' }))
      .rejects.toMatchObject({ httpStatus: 410, detail: { orphaned: true } })
  })

  it('throws TriggerInputError(400) when callbackUrl is not a valid URL', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(REPLAY_TPL)
    await expect(
      buildRunRequest('run-x', { templateId: 'tpl-replay', callbackUrl: 'not-a-url' }),
    ).rejects.toMatchObject({ httpStatus: 400 })
  })

  it('throws TriggerInputError(404) when variant is not found', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(REPLAY_TPL)
    hoisted.findVariant.mockResolvedValueOnce(null)
    await expect(buildRunRequest('run-x', { templateId: 'tpl-replay' }))
      .rejects.toMatchObject({ httpStatus: 404 })
  })

  it('throws TriggerInputError(410) when variant is archived', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(REPLAY_TPL)
    hoisted.findVariant.mockResolvedValueOnce({
      ...VARIANT,
      archivedAt: new Date('2025-01-01'),
    })
    await expect(buildRunRequest('run-x', { templateId: 'tpl-replay' }))
      .rejects.toMatchObject({ httpStatus: 410 })
  })

  // The run is filed and billed under the variant's workspace, so a
  // template naming another workspace's variant must not start one there.
  it('answers a variant from another workspace as a missing one', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(REPLAY_TPL)
    hoisted.findVariant.mockResolvedValueOnce({ ...VARIANT, workspaceId: 'ws-other' })
    const err = await buildRunRequest('run-x', { templateId: 'tpl-replay' }).catch(e => e)
    expect(err).toBeInstanceOf(TriggerInputError)
    expect(err).toMatchObject({ httpStatus: 404, message: "variant 'v-1' not found" })
  })

  it('answers a variant whose app is in another workspace as a missing app', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(REPLAY_TPL)
    hoisted.findApp.mockResolvedValueOnce({ ...APP, workspaceId: 'ws-other' })
    await expect(buildRunRequest('run-x', { templateId: 'tpl-replay' }))
      .rejects.toMatchObject({ httpStatus: 404, message: "application for variant 'v-1' not found" })
  })
})

// ── Replay kind ────────────────────────────────────────────────────────

describe('buildRunRequest — replay kind', () => {
  it('builds a TestRunRequest with phases=[execute] from a replay template', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(REPLAY_TPL)
    const built = await buildRunRequest('run-1', { templateId: 'tpl-replay' })
    expect(built.workspaceId).toBe('ws-1')
    expect(built.applicationId).toBe('app-1')
    expect(built.template._id).toBe('tpl-replay')
    expect(built.request.id).toBe('run-1')
    expect(built.request.phases).toEqual(['execute'])
    expect(built.browserConfig.type).toBe('chromium')
    expect(built.browserConfig.headless).toBe(true)
    expect(built.browserConfig.timeout).toBe(10000)
  })

  it('resolves suiteId to its current testCaseIds (latest-mode)', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, suiteId: 'suite-1' })
    hoisted.findSuite.mockResolvedValueOnce({
      _id: 'suite-1', workspaceId: 'ws-1', variantId: 'v-1', testCaseIds: ['tc-a', 'tc-b'],
    })
    const built = await buildRunRequest('run-2', { templateId: 'tpl-replay' })
    expect(built.request.testCaseIds).toEqual(['tc-a', 'tc-b'])
  })

  it("refuses a suite from another variant, since its tests belong to another app", async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, suiteId: 'suite-elsewhere' })
    hoisted.findSuite.mockResolvedValueOnce({
      _id: 'suite-elsewhere', workspaceId: 'ws-1', variantId: 'v-other', name: 'Smoke Tests',
      testCaseIds: ['tc-z'],
    })
    const err = await buildRunRequest('run-2b', { templateId: 'tpl-replay' }).catch(e => e)
    expect(err).toMatchObject({ httpStatus: 400 })
    expect(err.message).toBe("That suite belongs to a different variant, so its tests can't run here. Pick one of this variant's suites, or All tests.")
  })

  it('throws 410 when the suite is archived', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, suiteId: 'suite-archived' })
    hoisted.findSuite.mockResolvedValueOnce({
      _id: 'suite-archived', workspaceId: 'ws-1', variantId: 'v-1', name: 'Old Suite',
      testCaseIds: ['tc-a'],
      archivedAt: new Date('2025-01-01'),
    })
    await expect(buildRunRequest('run-3', { templateId: 'tpl-replay' }))
      .rejects.toMatchObject({ httpStatus: 410 })
  })

  it('passes through explicit testCaseIds without a suite lookup', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({
      ...REPLAY_TPL,
      testCaseIds: ['tc-x', 'tc-y'],
    })
    const built = await buildRunRequest('run-4', { templateId: 'tpl-replay' })
    expect(built.request.testCaseIds).toEqual(['tc-x', 'tc-y'])
    expect(hoisted.findSuite).not.toHaveBeenCalled()
    // Asked only which of the chosen tests exist, never for the whole app.
    expect(hoisted.findIdsByApplication).toHaveBeenCalledTimes(1)
    expect(hoisted.findIdsByApplication).toHaveBeenCalledWith('app-1', ['tc-x', 'tc-y'])
  })

  describe('chosen tests that no longer exist', () => {
    it('runs only the chosen tests that still exist, in the template order', async () => {
      hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, testCaseIds: ['tc-b', 'tc-gone', 'tc-a'] })
      // The repository answers in its own order; the run keeps the template's.
      hoisted.findIdsByApplication.mockResolvedValueOnce(['tc-a', 'tc-b'])
      const built = await buildRunRequest('run-del-1', { templateId: 'tpl-replay' })
      expect(built.request.testCaseIds).toEqual(['tc-b', 'tc-a'])
    })

    it('refuses the run when every chosen test is gone, instead of running all tests', async () => {
      hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, testCaseIds: ['tc-gone-1', 'tc-gone-2'] })
      hoisted.findIdsByApplication.mockResolvedValueOnce([])
      const err = await buildRunRequest('run-del-2', { templateId: 'tpl-replay' }).catch(e => e)
      expect(err).toBeInstanceOf(TriggerInputError)
      expect(err).toMatchObject({ httpStatus: 400 })
      expect(err.message).toBe('None of the tests this template runs exist anymore. Open its settings and choose tests.')
      // The empty list must not fall through to the whole application.
      expect(hoisted.findIdsByApplication).toHaveBeenCalledTimes(1)
    })

    it('does not run a test from another application named by a one-run override', async () => {
      hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, pool: 'manual' })
      hoisted.findIdsByApplication.mockResolvedValueOnce(['tc-mine'])
      const built = await buildRunRequest('run-del-3', {
        templateId: 'tpl-replay',
        settingsOverride: { testCaseIds: ['tc-mine', 'tc-other-app'] },
      })
      expect(hoisted.findIdsByApplication).toHaveBeenCalledWith('app-1', ['tc-mine', 'tc-other-app'])
      expect(built.request.testCaseIds).toEqual(['tc-mine'])
    })

    // The orchestrator loads a run's tests and scripts by id alone, so a
    // suite listing another app's tests would run them here.
    it('keeps a suite\'s tests to this app, in the suite\'s order', async () => {
      hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, suiteId: 'suite-1' })
      hoisted.findSuite.mockResolvedValueOnce({
        _id: 'suite-1', workspaceId: 'ws-1', variantId: 'v-1', testCaseIds: ['tc-b', 'tc-elsewhere', 'tc-a'],
      })
      hoisted.findIdsByApplication.mockResolvedValueOnce(['tc-a', 'tc-b'])
      const built = await buildRunRequest('run-del-4', { templateId: 'tpl-replay' })
      expect(hoisted.findIdsByApplication).toHaveBeenCalledWith('app-1', ['tc-b', 'tc-elsewhere', 'tc-a'])
      expect(built.request.testCaseIds).toEqual(['tc-b', 'tc-a'])
    })

    it('refuses a suite none of whose tests are this app\'s, instead of running all tests', async () => {
      hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, suiteId: 'suite-1' })
      hoisted.findSuite.mockResolvedValueOnce({
        _id: 'suite-1', workspaceId: 'ws-1', variantId: 'v-1', testCaseIds: ['tc-elsewhere'],
      })
      hoisted.findIdsByApplication.mockResolvedValueOnce([])
      await expect(buildRunRequest('run-del-5', { templateId: 'tpl-replay' })).rejects.toMatchObject({
        httpStatus: 400,
        message: "None of the tests in this suite are in this app. Open the suite and add this app's tests.",
      })
    })

    it('answers a suite from another workspace as a missing one', async () => {
      hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, suiteId: 'suite-1' })
      hoisted.findSuite.mockResolvedValueOnce({
        _id: 'suite-1', workspaceId: 'ws-other', variantId: 'v-1', testCaseIds: ['tc-a'],
      })
      await expect(buildRunRequest('run-del-6', { templateId: 'tpl-replay' }))
        .rejects.toMatchObject({ httpStatus: 404, message: "suite 'suite-1' not found" })
    })
  })

  // ── A pinned list: a failed-only re-run's original failures ──────────
  describe('pinned tests', () => {
    it('runs the pinned tests in place of the template\'s suite, without reading it', async () => {
      hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, suiteId: 'suite-1' })
      const built = await buildRunRequest('run-pin-1', { templateId: 'tpl-replay' }, { pinnedTestCaseIds: ['tc-b', 'tc-a'] })
      expect(built.request.testCaseIds).toEqual(['tc-b', 'tc-a'])
      expect(hoisted.findSuite).not.toHaveBeenCalled()
      expect(hoisted.findIdsByApplication).toHaveBeenCalledWith('app-1', ['tc-b', 'tc-a'])
    })

    it('is not refused by an archived suite or an emptied list on the template', async () => {
      hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, suiteId: 'suite-archived' })
      hoisted.findSuite.mockResolvedValue({
        _id: 'suite-archived', workspaceId: 'ws-1', variantId: 'v-1', name: 'Old Suite', testCaseIds: [], archivedAt: new Date('2025-01-01'),
      })
      const fromArchived = await buildRunRequest('run-pin-2', { templateId: 'tpl-replay' }, { pinnedTestCaseIds: ['tc-a'] })
      expect(fromArchived.request.testCaseIds).toEqual(['tc-a'])

      hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, testCaseIds: ['tc-gone-1'] })
      const fromEmptied = await buildRunRequest('run-pin-3', { templateId: 'tpl-replay' }, { pinnedTestCaseIds: ['tc-a'] })
      expect(fromEmptied.request.testCaseIds).toEqual(['tc-a'])
      // Only the pinned list was checked, never the template's.
      expect(hoisted.findIdsByApplication).not.toHaveBeenCalledWith('app-1', ['tc-gone-1'])
    })

    it('keeps out pinned tests deleted since or from another application, and refuses when none are left', async () => {
      hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL })
      hoisted.findIdsByApplication.mockResolvedValueOnce(['tc-mine'])
      const built = await buildRunRequest('run-pin-4', { templateId: 'tpl-replay' }, { pinnedTestCaseIds: ['tc-other-app', 'tc-mine'] })
      expect(built.request.testCaseIds).toEqual(['tc-mine'])

      hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL })
      hoisted.findIdsByApplication.mockResolvedValueOnce([])
      const err = await buildRunRequest('run-pin-5', { templateId: 'tpl-replay' }, { pinnedTestCaseIds: ['tc-gone'] }).catch(e => e)
      expect(err).toBeInstanceOf(TriggerInputError)
      expect(err).toMatchObject({ httpStatus: 400, message: 'None of the tests this run was asked to run exist anymore.' })
    })

    it('replaces the request\'s tests on a generation template too', async () => {
      hoisted.findTemplate.mockResolvedValueOnce({ ...GEN_TPL })
      const built = await buildRunRequest('run-pin-6', { templateId: 'tpl-gen' }, { pinnedTestCaseIds: ['tc-a'] })
      expect(built.request.testCaseIds).toEqual(['tc-a'])
    })

    it('cannot be set through the trigger body', async () => {
      hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, testCaseIds: ['tc-x'] })
      // What the public route passes: its request body, as TriggerInput.
      const body = { templateId: 'tpl-replay', pinnedTestCaseIds: ['tc-intruder'] } as unknown as TriggerInput
      const built = await buildRunRequest('run-pin-7', body)
      expect(built.request.testCaseIds).toEqual(['tc-x'])
    })
  })

  // ── "All tests" resolution ───────────────────────────────────────────

  it("resolves `__all__` to the template's own variant's tests", async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, suiteId: '__all__' })
    hoisted.findIdsByVariant.mockResolvedValueOnce(['tc-1', 'tc-2', 'tc-3'])
    const built = await buildRunRequest('run-all-1', { templateId: 'tpl-replay' })
    expect(built.request.testCaseIds).toEqual(['tc-1', 'tc-2', 'tc-3'])
    expect(hoisted.findIdsByVariant).toHaveBeenCalledWith('v-1')
    // Never every variant of the app, and never a suite lookup.
    expect(hoisted.findIdsByApplication).not.toHaveBeenCalled()
    expect(hoisted.findSuite).not.toHaveBeenCalled()
  })

  it('treats absent suiteId the same as `__all__` (the auto-created Default Replay shape)', async () => {
    // REPLAY_TPL has no suiteId and no testCaseIds, the shape every
    // per-variant auto-created Default Replay template ships with.
    hoisted.findTemplate.mockResolvedValueOnce(REPLAY_TPL)
    hoisted.findIdsByVariant.mockResolvedValueOnce(['tc-1', 'tc-2'])
    const built = await buildRunRequest('run-all-2', { templateId: 'tpl-replay' })
    expect(built.request.testCaseIds).toEqual(['tc-1', 'tc-2'])
    expect(hoisted.findIdsByVariant).toHaveBeenCalledWith('v-1')
    expect(hoisted.findIdsByApplication).not.toHaveBeenCalled()
  })

  it('refuses "All tests" on a variant with no tests, naming the variant', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(REPLAY_TPL)
    hoisted.findIdsByVariant.mockResolvedValueOnce([])
    // One call, matched on both the status and the words a person reads in
    // the CI log or on screen.
    await expect(buildRunRequest('run-empty', { templateId: 'tpl-replay' }))
      .rejects.toMatchObject({
        httpStatus: 400,
        message: 'Prod has no tests yet. Create tests for it first, then run this again.',
      })
  })
})

// ── targetUrlOverride ──────────────────────────────────────────────────

describe('buildRunRequest — targetUrlOverride', () => {
  it('uses variant.baseUrl when no override supplied (existing behavior)', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(REPLAY_TPL)
    const built = await buildRunRequest('run-no-override', { templateId: 'tpl-replay' })
    expect(built.request.targetUrl).toBe(VARIANT.baseUrl)
    // The variant shape on the request still carries the canonical baseUrl —
    // only the per-run targetUrl shifts.
    expect(built.request.variant?.baseUrl).toBe(VARIANT.baseUrl)
  })

  it('overrides targetUrl when targetUrlOverride is supplied (replay kind)', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(REPLAY_TPL)
    const built = await buildRunRequest('run-override', {
      templateId: 'tpl-replay',
      targetUrlOverride: 'https://pr42.preview.acme.com',
    })
    expect(built.request.targetUrl).toBe('https://pr42.preview.acme.com')
    // Critical invariant: the variant's persisted baseUrl is
    // NEVER mutated — only the per-run request's targetUrl shifts.
    expect(built.request.variant?.baseUrl).toBe(VARIANT.baseUrl)
  })

  it('overrides targetUrl for generation kind', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(GEN_TPL)
    const built = await buildRunRequest('run-gen-override', {
      templateId: 'tpl-gen',
      targetUrlOverride: 'https://staging.example.com',
    })
    expect(built.request.targetUrl).toBe('https://staging.example.com')
    expect(built.request.variant?.baseUrl).toBe(VARIANT.baseUrl)
  })

  it('overrides targetUrl for resume kind', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(RESUME_TPL)
    const built = await buildRunRequest('run-resume-override', {
      templateId: 'tpl-resume',
      targetUrlOverride: 'https://staging.example.com',
    })
    expect(built.request.targetUrl).toBe('https://staging.example.com')
    expect(built.request.variant?.baseUrl).toBe(VARIANT.baseUrl)
  })

  // Every run-start route takes the address from the caller's body, so it
  // is checked before anything is loaded.
  it.each([
    ['not an address at all', 'pr42 preview'],
    ['a file path', 'file:///etc/passwd'],
    ['a script', 'javascript:alert(1)'],
    ['empty text', '   '],
  ])('refuses an address that is %s, before loading the template', async (_label, targetUrlOverride) => {
    await expect(buildRunRequest('run-bad-address', { templateId: 'tpl-replay', targetUrlOverride })).rejects.toMatchObject({
      name: 'Error',
      httpStatus: 400,
    })
    expect(hoisted.findTemplate).not.toHaveBeenCalled()
  })
})

describe('targetUrlProblem', () => {
  it('accepts http and https addresses', () => {
    expect(targetUrlProblem('https://pr42.preview.acme.com/path/')).toBeNull()
    expect(targetUrlProblem('http://localhost:8080')).toBeNull()
  })

  it('refuses an address with a ? or # part, which saved tests would drop from every page but the first', () => {
    expect(targetUrlProblem('https://pr42.preview.acme.com/path?tenant=1')).toMatch(/can't end with a \? or # part/)
    expect(targetUrlProblem('https://pr42.preview.acme.com/path#top')).toMatch(/can't end with a \? or # part/)
  })

  it('says why another address is refused', () => {
    expect(targetUrlProblem('ftp://files.acme.com')).toMatch(/http:\/\/ or https:\/\//)
    expect(targetUrlProblem(42)).toMatch(/full web address/)
  })
})

// ── Generation kind ────────────────────────────────────────────────────

describe('buildRunRequest — generation kind', () => {
  it('builds a TestRunRequest with the template phases and aiInstructions', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(GEN_TPL)
    const built = await buildRunRequest('run-5', { templateId: 'tpl-gen' })
    expect(built.request.aiInstructions).toBe('Test all critical flows')
    expect(built.request.maxTestCases).toBe(5)
    expect(built.request.phases).toEqual(['plan', 'generate', 'execute', 'heal'])
    expect(built.browserConfig.type).toBe('chromium')
    expect(built.browserConfig.timeout).toBe(5000)
  })

  it('carries "Automatically plan prerequisite tests", reading a template saved before it as on', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(GEN_TPL)
    expect((await buildRunRequest('run-p1', { templateId: 'tpl-gen' })).request.planPrerequisiteTests).toBe(true)
    hoisted.findTemplate.mockResolvedValueOnce({ ...GEN_TPL, planPrerequisiteTests: false })
    expect((await buildRunRequest('run-p2', { templateId: 'tpl-gen' })).request.planPrerequisiteTests).toBe(false)
  })

  it('takes "Automatically plan prerequisite tests" cleared for one run, from Run without saving', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...GEN_TPL, pool: 'manual' })
    const built = await buildRunRequest('run-p3', { templateId: 'tpl-gen', settingsOverride: { planPrerequisiteTests: false } })
    expect(built.request.planPrerequisiteTests).toBe(false)
  })

  it('carries "Automatically replace weak checks", on only for a saved true, and off on replay and resume', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(GEN_TPL)
    expect((await buildRunRequest('run-w1', { templateId: 'tpl-gen' })).request.replaceWeakChecks).toBe(false)
    hoisted.findTemplate.mockResolvedValueOnce({ ...GEN_TPL, replaceWeakChecks: true })
    expect((await buildRunRequest('run-w2', { templateId: 'tpl-gen' })).request.replaceWeakChecks).toBe(true)
    hoisted.findTemplate.mockResolvedValueOnce({ ...GEN_TPL, replaceWeakChecks: 'true' })
    expect((await buildRunRequest('run-w3', { templateId: 'tpl-gen' })).request.replaceWeakChecks).toBe(false)
    hoisted.findTemplate.mockResolvedValueOnce({ ...RESUME_TPL, replaceWeakChecks: true })
    expect((await buildRunRequest('run-w4', { templateId: 'tpl-resume' })).request.replaceWeakChecks).toBe(false)
  })

  it('takes "Automatically replace weak checks" for one run only as a real boolean', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...GEN_TPL, pool: 'manual' })
    expect((await buildRunRequest('run-w5', { templateId: 'tpl-gen', settingsOverride: { replaceWeakChecks: true } })).request.replaceWeakChecks).toBe(true)
    for (const sent of ['true', 'false', 1]) {
      hoisted.findTemplate.mockResolvedValueOnce({ ...GEN_TPL, pool: 'manual' })
      await expect(buildRunRequest('run-w6', { templateId: 'tpl-gen', settingsOverride: { replaceWeakChecks: sent } }))
        .rejects.toMatchObject({ httpStatus: 400 })
    }
  })

  it('defaults maxTestCases to 1 when the template does not carry one (Copilot review)', async () => {
    // Older generation templates may have been saved before the
    // Mongoose default was added, so the lean-read returns
    // maxTestCases: undefined. Without the explicit fallback the
    // planner would default to MAX_TEST_CASES_HARD_CAP (5) on the
    // missing-value path. We want 1 — the smallest useful loop.
    const { maxTestCases, ...rest } = GEN_TPL as Record<string, unknown> & { maxTestCases?: number }
    void maxTestCases
    hoisted.findTemplate.mockResolvedValueOnce({ ...rest, kind: 'generation' })
    const built = await buildRunRequest('run-5b', { templateId: 'tpl-gen' })
    expect(built.request.maxTestCases).toBe(1)
  })

  it('preserves a legitimate 0 on the template (Number.isFinite guard, Copilot review)', async () => {
    // 0 is a falsy number; the old `t.maxTestCases || 1` form would
    // have silently rewritten it to 1 before the planner saw it.
    // Number.isFinite keeps 0 in the request; the planner clamp
    // then bumps it to its 1 floor — same end result, but the
    // semantic survives the intermediate hop honestly.
    hoisted.findTemplate.mockResolvedValueOnce({ ...GEN_TPL, maxTestCases: 0 })
    const built = await buildRunRequest('run-5c', { templateId: 'tpl-gen' })
    expect(built.request.maxTestCases).toBe(0)
  })
})

// ── Resume kind ────────────────────────────────────────────────────────

describe('buildRunRequest — resume kind', () => {
  it('builds a TestRunRequest with resumeMode=true and the phaseFilter', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(RESUME_TPL)
    const built = await buildRunRequest('run-6', { templateId: 'tpl-resume' })
    expect(built.request.resumeMode).toBe(true)
    // The resume template's phaseFilter becomes both phases and resumePhases.
    expect(built.request.phases).toEqual(['generate', 'execute'])
    expect(built.request.resumePhases).toEqual(['generate', 'execute'])
  })

  it('defaults to all phases when phaseFilter is empty', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...RESUME_TPL, phaseFilter: [] })
    const built = await buildRunRequest('run-7', { templateId: 'tpl-resume' })
    expect(built.request.resumeMode).toBe(true)
    expect(built.request.phases).toEqual(['plan', 'generate', 'execute', 'heal'])
  })

  // The authoring dialog's resume mode has always shown "Max test cases (this
  // pass)" and sent the value, but the resume branch never read it — so the
  // orchestrator's `?? 1` fallback took over and a resume pass generated ONE
  // test case no matter what the operator picked.
  it('carries maxTestCases through so a pass can generate more than one case', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...RESUME_TPL, maxTestCases: 4 })
    const built = await buildRunRequest('run-8', { templateId: 'tpl-resume' })
    expect(built.request.maxTestCases).toBe(4)
  })

  it('falls back to 1 when maxTestCases is absent or not a number', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(RESUME_TPL)
    expect((await buildRunRequest('run-9', { templateId: 'tpl-resume' })).request.maxTestCases).toBe(1)
    hoisted.findTemplate.mockResolvedValueOnce({ ...RESUME_TPL, maxTestCases: undefined })
    expect((await buildRunRequest('run-10', { templateId: 'tpl-resume' })).request.maxTestCases).toBe(1)
  })

  // A template saved through the API can hold any number; only the planner
  // used to hold a run to the ceiling, so a Resume took whatever it stored.
  it('holds a stored number above the ceiling to the ceiling', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...RESUME_TPL, maxTestCases: 50 })
    expect((await buildRunRequest('run-11', { templateId: 'tpl-resume' })).request.maxTestCases).toBe(5)
  })

  it('holds a one-run number above the ceiling to the ceiling too', async () => {
    // A one-run override is only for runs a person starts.
    hoisted.findTemplate.mockResolvedValueOnce({ ...RESUME_TPL, pool: 'manual', maxTestCases: 2 })
    const built = await buildRunRequest('run-12', {
      templateId: 'tpl-resume',
      settingsOverride: { maxTestCases: 50 },
    })
    expect(built.request.maxTestCases).toBe(5)
  })

  it('follows the ceiling the install sets', async () => {
    const before = process.env.MAX_TEST_CASES_HARD_CAP
    process.env.MAX_TEST_CASES_HARD_CAP = '8'
    try {
      hoisted.findTemplate.mockResolvedValueOnce({ ...RESUME_TPL, maxTestCases: 50 })
      expect((await buildRunRequest('run-13', { templateId: 'tpl-resume' })).request.maxTestCases).toBe(8)
    } finally {
      if (before === undefined) delete process.env.MAX_TEST_CASES_HARD_CAP
      else process.env.MAX_TEST_CASES_HARD_CAP = before
    }
  })

  it('never takes fewer than one test', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...RESUME_TPL, maxTestCases: 0 })
    expect((await buildRunRequest('run-14', { templateId: 'tpl-resume' })).request.maxTestCases).toBe(1)
  })
})

// ── TriggerInputError shape ────────────────────────────────────────────

describe('TriggerInputError', () => {
  it('is an instance of Error', () => {
    const err = new TriggerInputError('bad input', 400)
    expect(err).toBeInstanceOf(Error)
    expect(err.httpStatus).toBe(400)
    expect(err.message).toBe('bad input')
  })

  it('carries detail payload when provided', () => {
    const err = new TriggerInputError('orphaned', 410, { orphaned: true, templateId: 'x' })
    expect(err.detail).toEqual({ orphaned: true, templateId: 'x' })
  })
})

describe('test timeout has one source', () => {
  // No call site carries its own literal fallback. Before
  // this, three sites here fell back to 5000 while the schema defaulted
  // to 10000 and the config generator declared 30000 — reading any one
  // of them gave the wrong answer about what actually ran.
  const KINDS = [
    { name: 'replay', tpl: REPLAY_TPL },
    { name: 'generation', tpl: GEN_TPL },
    { name: 'resume', tpl: RESUME_TPL },
  ]

  for (const { name, tpl } of KINDS) {
    it(`falls back to the shared default for a ${name} template with no stored value`, async () => {
      hoisted.findTemplate.mockResolvedValueOnce({ ...tpl, playwrightTimeout: undefined })
      const built = await buildRunRequest('run-t', { templateId: tpl._id })
      expect(built.browserConfig.timeout).toBe(DEFAULT_PLAYWRIGHT_TIMEOUT_MS)
    })
  }

  it('still honors a stored value — the constant is a fallback, not an override', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...REPLAY_TPL, playwrightTimeout: 120_000 })
    const built = await buildRunRequest('run-u', { templateId: 'tpl-replay' })
    expect(built.browserConfig.timeout).toBe(120_000)
  })
})

describe('the time limit per browser action a run uses', () => {
  it('is the saved one, for runs that plan or write', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...GEN_TPL, playwrightTimeout: 240_000, browserStepTimeout: 200_000 })
    expect((await buildRunRequest('run-s1', { templateId: 'tpl-gen' })).browserConfig.stepTimeout).toBe(200_000)
    hoisted.findTemplate.mockResolvedValueOnce({ ...RESUME_TPL, playwrightTimeout: 240_000, browserStepTimeout: 90_000 })
    expect((await buildRunRequest('run-s2', { templateId: RESUME_TPL._id })).browserConfig.stepTimeout).toBe(90_000)
  })

  it('is the default for settings saved before it existed, never above their limit per test', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...GEN_TPL, playwrightTimeout: 180_000, browserStepTimeout: undefined })
    expect((await buildRunRequest('run-s3', { templateId: 'tpl-gen' })).browserConfig.stepTimeout).toBe(120_000)
    hoisted.findTemplate.mockResolvedValueOnce({ ...GEN_TPL, playwrightTimeout: 60_000, browserStepTimeout: undefined })
    expect((await buildRunRequest('run-s4', { templateId: 'tpl-gen' })).browserConfig.stepTimeout).toBe(60_000)
    // Cleared by a save reads the same as never set.
    hoisted.findTemplate.mockResolvedValueOnce({ ...RESUME_TPL, playwrightTimeout: 7_000, browserStepTimeout: null })
    expect((await buildRunRequest('run-s4b', { templateId: RESUME_TPL._id })).browserConfig.stepTimeout).toBe(7_000)
  })

  it('stays under a limit per test that one run lowered', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...RESUME_TPL, pool: 'manual', playwrightTimeout: 180_000, browserStepTimeout: 120_000 })
    const built = await buildRunRequest('run-s5', { templateId: RESUME_TPL._id, settingsOverride: { playwrightTimeout: 60_000 } })
    expect(built.browserConfig.timeout).toBe(60_000)
    expect(built.browserConfig.stepTimeout).toBe(60_000)
  })

  it('is not set for a run that only runs finished tests', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(REPLAY_TPL)
    expect((await buildRunRequest('run-s6', { templateId: 'tpl-replay' })).browserConfig.stepTimeout).toBeUndefined()
  })
})


// ── Per-run candidate picks ───────────────────────────────────────────

describe('per-run pickedCandidateIds', () => {
  it("uses the trigger picks instead of the template's", async () => {
    hoisted.findTemplate.mockResolvedValue({ ...GEN_TPL, pickedCandidateIds: ['saved-1', 'saved-2'] })

    const built = await buildRunRequest('run-1', {
      templateId: 'tpl-gen',
      pickedCandidateIds: ['picked-1'],
    })

    expect(built.request.pickedCandidateIds).toEqual(['picked-1'])
  })

  it('never writes the picks back onto the template', async () => {
    // The whole reason this field exists rather than the UI patching the
    // template first: a scheduled run must not inherit what someone ticked
    // on the Proposed tab this afternoon.
    const tpl = { ...GEN_TPL, pickedCandidateIds: ['saved-1'] }
    hoisted.findTemplate.mockResolvedValue(tpl)

    await buildRunRequest('run-1', { templateId: 'tpl-gen', pickedCandidateIds: ['picked-1'] })

    expect(tpl.pickedCandidateIds).toEqual(['saved-1'])
  })

  it('falls back to the template when the trigger sends none', async () => {
    hoisted.findTemplate.mockResolvedValue({ ...GEN_TPL, pickedCandidateIds: ['saved-1'] })

    const built = await buildRunRequest('run-1', { templateId: 'tpl-gen' })

    expect(built.request.pickedCandidateIds).toEqual(['saved-1'])
  })

  it('treats an empty trigger array as absent, not as "run with no seeds"', async () => {
    hoisted.findTemplate.mockResolvedValue({ ...GEN_TPL, pickedCandidateIds: ['saved-1'] })

    const built = await buildRunRequest('run-1', { templateId: 'tpl-gen', pickedCandidateIds: [] })

    expect(built.request.pickedCandidateIds).toEqual(['saved-1'])
  })

  it('scopes the picks to this workspace and application', async () => {
    hoisted.findTemplate.mockResolvedValue({ ...GEN_TPL })

    await buildRunRequest('run-1', { templateId: 'tpl-gen', pickedCandidateIds: ['a', 'b'] })

    expect(hoisted.filterIdsInApplication).toHaveBeenCalledWith(['a', 'b'], 'ws-1', 'app-1')
  })

  it('refuses, saying why, when every selected id is dropped', async () => {
    // An inactive id only arrives from a stale page or a hand-made request.
    // Running anyway fell through to a run with no picks and no Agent
    // Prompt, refused with a message about a prompt the tester never saw.
    hoisted.findTemplate.mockResolvedValue({ ...GEN_TPL })
    hoisted.filterIdsInApplication.mockResolvedValue([])

    const err = await buildRunRequest('run-1', { templateId: 'tpl-gen', pickedCandidateIds: ['archived'] }).catch(e => e)

    expect(err).toBeInstanceOf(TriggerInputError)
    expect(err.httpStatus).toBe(409)
    expect(err.message).toBe('None of the selected tests can be created now. They were archived, deleted or replaced. Select them again.')
  })

  it("does not fall back to the template's own picks when every selected id is dropped", async () => {
    hoisted.findTemplate.mockResolvedValue({ ...GEN_TPL, pickedCandidateIds: ['saved-1'] })
    hoisted.filterIdsInApplication.mockResolvedValue([])

    await expect(
      buildRunRequest('run-1', { templateId: 'tpl-gen', pickedCandidateIds: ['gone'] }),
    ).rejects.toBeInstanceOf(TriggerInputError)
  })

  it('drops an id that does not belong, and runs with what is left', async () => {
    // A request body is not vouched for by anything upstream, so an id from
    // another workspace must not reach the planner. Failing the whole run
    // would be worse than seeding the rest — the realistic cause is a
    // candidate archived between page load and button press.
    hoisted.findTemplate.mockResolvedValue({ ...GEN_TPL })
    hoisted.filterIdsInApplication.mockResolvedValue(['mine'])

    const built = await buildRunRequest('run-1', {
      templateId: 'tpl-gen',
      pickedCandidateIds: ['mine', 'someone-elses'],
    })

    expect(built.request.pickedCandidateIds).toEqual(['mine'])
  })

  // A template's saved picks aren't checked when it is saved, so the run
  // keeps them to this app as it does a trigger's.
  it("keeps the template's own picks to this workspace and application", async () => {
    hoisted.findTemplate.mockResolvedValue({ ...GEN_TPL, pickedCandidateIds: ['saved-1', 'someone-elses'] })
    hoisted.filterIdsInApplication.mockResolvedValue(['saved-1'])

    const built = await buildRunRequest('run-1', { templateId: 'tpl-gen' })

    expect(hoisted.filterIdsInApplication).toHaveBeenCalledWith(['saved-1', 'someone-elses'], 'ws-1', 'app-1')
    expect(built.request.pickedCandidateIds).toEqual(['saved-1'])
  })

  it("runs with no picks when none of the template's own are this app's", async () => {
    hoisted.findTemplate.mockResolvedValue({ ...GEN_TPL, pickedCandidateIds: ['someone-elses'] })
    hoisted.filterIdsInApplication.mockResolvedValue([])

    const built = await buildRunRequest('run-1', { templateId: 'tpl-gen' })

    expect(built.request.pickedCandidateIds).toBeUndefined()
  })

  it('ignores picks on a resume run, which has no planner phase to seed', async () => {
    hoisted.findTemplate.mockResolvedValue(RESUME_TPL)

    const built = await buildRunRequest('run-1', {
      templateId: 'tpl-resume',
      pickedCandidateIds: ['picked-1'],
    })

    expect(built.request.pickedCandidateIds).toBeUndefined()
    expect(hoisted.filterIdsInApplication).not.toHaveBeenCalled()
  })
})

describe('Video capture reaches the run request', () => {
  it.each([
    ['replay', REPLAY_TPL],
    ['generation', GEN_TPL],
    ['resume', RESUME_TPL],
  ] as const)('a %s template saved before the setting keeps failures only', async (_kind, tpl) => {
    hoisted.findTemplate.mockResolvedValueOnce(tpl)
    const built = await buildRunRequest('run-video', { templateId: tpl._id })
    expect(built.request.captureVideo).toBe('on-failure')
  })

  it.each([
    ['replay', REPLAY_TPL],
    ['generation', GEN_TPL],
    ['resume', RESUME_TPL],
  ] as const)('a %s template carries its saved choice', async (_kind, tpl) => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...tpl, captureVideo: 'always' })
    const built = await buildRunRequest('run-video', { templateId: tpl._id })
    expect(built.request.captureVideo).toBe('always')
  })
})
