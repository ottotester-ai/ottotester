/**
 * dispatchRerunFromCheckRun — unit tests for the operator-initiated
 * re-run path.
 *
 * Specifically pins the buildMetadata-preservation contract: when an
 * operator clicks "Re-run all" / "Re-run failed only" on a failed
 * Check Run, the new run must inherit the originating run's
 * `buildMetadata` (commit SHA + repo + PR attribution) so its Check
 * Run reporter can post on the SAME commit. Without preservation,
 * the re-run dispatches but the PR's Checks tab shows the stale
 * failed Check Run with no indication anything happened — which
 * breaks the action-button feature loop the parent PR sells.
 *
 * Coverage:
 *   1. Originating run with full CI buildMetadata → new run's
 *      buildMetadata carries repo + commitSha + extras + rerunOf +
 *      rerunMode (merge order: re-run keys win on collision).
 *   2. Originating run with NO buildMetadata → new run's
 *      buildMetadata is the minimum `{rerunOf, rerunMode}` and a
 *      warning is logged (the Check Run reporter will skip
 *      silently — operators get one log line correlating the silent
 *      UX).
 *   3. mode='failed-only' with no failed tests → no dispatch (the
 *      action button is hidden by the reporter when failed=0, but
 *      a stale Check Run can still surface a click).
 *   4. mode='failed-only' finds the failed tests through the first
 *      run's execution records and their scripts, since a stored
 *      result's id is a fresh id, not its test's. It re-runs only those
 *      that still exist in the run's application, in the order they
 *      ran, each once; leaves out sign-in helpers; and starts nothing,
 *      with a log line, when none are left or none can be traced. A
 *      surviving failure taken out of the suite is still re-run.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// ── Mock the dependency graph (same shape as triggerDispatcher.test.ts) ──

const mockBuildRunRequest = vi.fn()
const mockAdmitRun = vi.fn()
const mockRunRepoCreate = vi.fn()
const mockRunRepoFindById = vi.fn()
const mockStartTestRun = vi.fn()
const mockOnRunStart = vi.fn()
const mockOnRunTerminal = vi.fn()

vi.mock('@server/application/runs/buildRunRequest.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/runs/buildRunRequest.js')>()
  return {
    ...actual,
    buildRunRequest: (...a: unknown[]) => mockBuildRunRequest(...a),
  }
})

vi.mock('@server/application/runs/admissionGate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/runs/admissionGate.js')>()
  return {
    ...actual,
    admitRun: (...a: unknown[]) => mockAdmitRun(...a),
  }
})

vi.mock('@server/domain/testRuns/runRepository.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/domain/testRuns/runRepository.js')>()
  return {
    ...actual,
    create: (...a: unknown[]) => mockRunRepoCreate(...a),
    findById: (...a: unknown[]) => mockRunRepoFindById(...a),
    updateRunStatus: vi.fn(async () => {}),
  }
})

// Which of the asked-about tests still exist in the application. By
// default all of them; a test that deletes some narrows this.
const mockFindIdsByApplication = vi.fn()
vi.mock('@server/domain/testCases/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/domain/testCases/index.js')>()
  return {
    ...actual,
    testCaseRepo: {
      ...actual.testCaseRepo,
      findIdsByApplication: (...a: unknown[]) => mockFindIdsByApplication(...a),
    },
  }
})

// A run's execution records, and the scripts they name. A failed-only
// re-run finds the failed tests through these, not through results.
const mockOutcomesForRun = vi.fn()
vi.mock('@server/domain/testExecutions/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/domain/testExecutions/index.js')>()
  return { ...actual, outcomesForRun: (...a: unknown[]) => mockOutcomesForRun(...a) }
})
const mockFindScriptsByIds = vi.fn()
vi.mock('@server/domain/testScripts/scriptRepository.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/domain/testScripts/scriptRepository.js')>()
  return { ...actual, findByIds: (...a: unknown[]) => mockFindScriptsByIds(...a) }
})

vi.mock('@server/application/pipeline/orchestrator.js', () => ({
  startTestRun: (...a: unknown[]) => mockStartTestRun(...a),
}))

vi.mock('@server/application/pipeline/resultDedup.js', () => ({
  dedupeAndWarn: (results: unknown) => results,
  summarizeResults: (_r: unknown, summary: unknown) => summary,
}))

vi.mock('@server/application/ci/triggerHook.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/ci/triggerHook.js')>()
  return {
    ...actual,
    onRunStart: (...a: unknown[]) => mockOnRunStart(...a),
    onRunTerminal: (...a: unknown[]) => mockOnRunTerminal(...a),
  }
})

// Import AFTER the mocks so the dispatcher module picks them up.
const { dispatchRerunFromCheckRun, _clearDedupeCacheForTests } =
  await import('@server/application/ci/triggerDispatcher.js')

// ── Helpers ─────────────────────────────────────────────────────────────

function makeBuiltRunRequest() {
  return {
    request: {
      id: 'new-run-1',
      phases: ['execute'],
      testCaseIds: ['tc-1', 'tc-2'],
    },
    browserConfig: { type: 'chromium', headless: true, timeout: 10000 },
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    template: {
      _id: 'tpl-replay',
      kind: 'replay',
      variantId: 'var-1',
      suiteId: '__all__',
      workspaceId: 'ws-1',
    },
  }
}

beforeEach(() => {
  _clearDedupeCacheForTests()
  // Like the real builder, a pinned list becomes the request's tests.
  mockBuildRunRequest.mockReset().mockImplementation(async (_runId: string, _input: unknown, options?: { pinnedTestCaseIds?: string[] }) => {
    const built = makeBuiltRunRequest()
    if (options?.pinnedTestCaseIds) built.request.testCaseIds = [...options.pinnedTestCaseIds]
    return built
  })
  mockAdmitRun.mockReset().mockResolvedValue(undefined)
  mockRunRepoCreate.mockReset().mockResolvedValue({})
  mockRunRepoFindById.mockReset()
  mockStartTestRun.mockReset().mockResolvedValue('new-run-1')
  mockOnRunStart.mockReset().mockResolvedValue(undefined)
  mockOnRunTerminal.mockReset().mockResolvedValue(undefined)
  mockFindIdsByApplication.mockReset().mockImplementation(async (_app: string, among?: readonly string[]) => [...(among ?? [])])
  mockOutcomesForRun.mockReset().mockResolvedValue([])
  mockFindScriptsByIds.mockReset().mockResolvedValue([])
})

/** The test ids the new run was started with. */
function startedWith(): string[] {
  const request = mockStartTestRun.mock.calls[0]![0] as { testCaseIds: string[] }
  return request.testCaseIds
}

/** One failing execution of the first run: the script it ran, the test
 * that script belongs to (absent when the script was deleted since),
 * and optionally its spec file and status. */
interface Failure { script: string | null; test?: string; file?: string; status?: string }

/** A first run shaped as a real one: each stored result has a fresh id,
 * unrelated to its test, so only the execution records lead to the
 * failed tests. One test passed. */
function firstRun(id: string, failures: Failure[]) {
  mockRunRepoFindById.mockResolvedValue({
    _id: id,
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    templateId: 'tpl-replay',
    results: [
      { id: crypto.randomUUID(), status: 'passed' },
      ...failures.map(() => ({ id: crypto.randomUUID(), status: 'failed' })),
    ],
    buildMetadata: { repo: 'org/repo', commitSha: `sha-${id}` },
  })
  mockOutcomesForRun.mockResolvedValue([
    { testScriptId: 'scr-pass', testFile: '/runs/r/tests/pass.spec.ts', status: 'passed' },
    ...failures.map((f) => ({
      testScriptId: f.script,
      testFile: f.file ?? `/runs/r/tests/${f.script ?? 'legacy'}.spec.ts`,
      status: f.status ?? 'failed',
    })),
  ])
  mockFindScriptsByIds.mockImplementation(async (ids: string[]) =>
    failures.filter((f) => f.script && f.test && ids.includes(f.script)).map((f) => ({ _id: f.script, testCaseId: f.test })),
  )
}

// ── Tests ───────────────────────────────────────────────────────────────

describe('dispatchRerunFromCheckRun — buildMetadata preservation', () => {
  it('forwards the originating run\'s buildMetadata to the new run, merging rerunOf + rerunMode on top', async () => {
    mockRunRepoFindById.mockResolvedValue({
      _id: 'orig-run-1',
      workspaceId: 'ws-1',
      templateId: 'tpl-replay',
      results: [],
      buildMetadata: {
        repo: 'acme/checkout',
        commitSha: 'abc123def456',
        pullRequestNumber: 42,
        extras: 'preserved',
      },
    })

    await dispatchRerunFromCheckRun('orig-run-1', 'all')

    // The new run was pre-created with the merged buildMetadata.
    expect(mockRunRepoCreate).toHaveBeenCalledOnce()
    const createArgs = mockRunRepoCreate.mock.calls[0]![0] as { buildMetadata: Record<string, unknown> }
    expect(createArgs.buildMetadata).toMatchObject({
      repo: 'acme/checkout',
      commitSha: 'abc123def456',
      pullRequestNumber: 42,
      extras: 'preserved',
      rerunOf: 'orig-run-1',
      rerunMode: 'all',
    })

    // The same merged metadata flows through to buildRunRequest (so
    // downstream reporters on the new run can post on the same commit).
    const builtArgs = mockBuildRunRequest.mock.calls[0]![1] as { buildMetadata: Record<string, unknown> }
    expect(builtArgs.buildMetadata).toMatchObject({
      repo: 'acme/checkout',
      commitSha: 'abc123def456',
      rerunOf: 'orig-run-1',
      rerunMode: 'all',
    })
  })

  it('rerunOf / rerunMode win on key collision (defensive merge order)', async () => {
    // A pathological originating row that already has `rerunOf` /
    // `rerunMode` (e.g. it was itself a re-run) must not shadow the
    // current attribution. The merge order in the implementation
    // overlays {rerunOf, rerunMode} on top of the spread.
    mockRunRepoFindById.mockResolvedValue({
      _id: 'orig-run-2',
      workspaceId: 'ws-1',
      templateId: 'tpl-replay',
      results: [],
      buildMetadata: {
        repo: 'org/repo',
        commitSha: 'sha-2',
        rerunOf: 'ancestor-run',
        rerunMode: 'failed-only',
      },
    })

    await dispatchRerunFromCheckRun('orig-run-2', 'all')

    const createArgs = mockRunRepoCreate.mock.calls[0]![0] as { buildMetadata: Record<string, unknown> }
    expect(createArgs.buildMetadata.rerunOf).toBe('orig-run-2') // not 'ancestor-run'
    expect(createArgs.buildMetadata.rerunMode).toBe('all') // not 'failed-only'
    expect(createArgs.buildMetadata.repo).toBe('org/repo') // preserved
    expect(createArgs.buildMetadata.commitSha).toBe('sha-2') // preserved
  })

  it('falls back to the minimum {rerunOf, rerunMode} + warns when originating has no buildMetadata', async () => {
    mockRunRepoFindById.mockResolvedValue({
      _id: 'orig-run-3',
      workspaceId: 'ws-1',
      templateId: 'tpl-replay',
      results: [],
      // No buildMetadata field — legacy row from before build metadata
      // was saved, or a non-CI run that fell through this code path.
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    try {
      await dispatchRerunFromCheckRun('orig-run-3', 'all')

      const createArgs = mockRunRepoCreate.mock.calls[0]![0] as { buildMetadata: Record<string, unknown> }
      expect(createArgs.buildMetadata).toEqual({
        rerunOf: 'orig-run-3',
        rerunMode: 'all',
      })

      // Operator-visible warning: the silent UX (no Check Run posted
      // on the re-run) is correlated to one log line they can grep.
      const warnedAboutMissing = warnSpy.mock.calls.some((args) =>
        args.some(
          (arg) =>
            typeof arg === 'string' &&
            arg.includes('no persisted buildMetadata') &&
            arg.includes('orig-run-3'),
        ),
      )
      expect(warnedAboutMissing).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('skips dispatch entirely on mode=failed-only when no failed tests exist', async () => {
    mockRunRepoFindById.mockResolvedValue({
      _id: 'orig-run-4',
      workspaceId: 'ws-1',
      templateId: 'tpl-replay',
      results: [
        { id: 'tc-1', status: 'passed' },
        { id: 'tc-2', status: 'passed' },
      ],
      buildMetadata: { repo: 'org/repo', commitSha: 'sha-4' },
    })

    await dispatchRerunFromCheckRun('orig-run-4', 'failed-only')

    // No build, no admit, no create — the early no-op fires before
    // any of the downstream chain.
    expect(mockBuildRunRequest).not.toHaveBeenCalled()
    expect(mockRunRepoCreate).not.toHaveBeenCalled()
    expect(mockStartTestRun).not.toHaveBeenCalled()
    expect(mockOutcomesForRun).not.toHaveBeenCalled()
  })
})

describe('dispatchRerunFromCheckRun — which failed tests a failed-only re-run runs', () => {
  it('runs the tests that failed, found through the run\'s executions, not the result ids', async () => {
    firstRun('orig-f-1', [{ script: 'scr-a', test: 'tc-a' }, { script: 'scr-b', test: 'tc-b' }])
    await dispatchRerunFromCheckRun('orig-f-1', 'failed-only')
    expect(mockOutcomesForRun).toHaveBeenCalledWith('ws-1', 'orig-f-1')
    expect(mockFindScriptsByIds).toHaveBeenCalledWith(['scr-a', 'scr-b'])
    expect(startedWith()).toEqual(['tc-a', 'tc-b'])
    const builtArgs = mockBuildRunRequest.mock.calls[0]![1] as { buildMetadata: Record<string, unknown> }
    expect(builtArgs.buildMetadata.rerunMode).toBe('failed-only')
  })

  it('counts timed-out and interrupted tests as failed, as test reporting does', async () => {
    firstRun('orig-f-2', [{ script: 'scr-a', test: 'tc-a', status: 'timedOut' }, { script: 'scr-b', test: 'tc-b', status: 'interrupted' }])
    await dispatchRerunFromCheckRun('orig-f-2', 'failed-only')
    expect(startedWith()).toEqual(['tc-a', 'tc-b'])
  })

  it('leaves out a test deleted since (its script and its test gone), and counts it by reason', async () => {
    // Deleting a test deletes its script first, so neither record is left.
    firstRun('orig-f-3', [{ script: 'scr-gone' }, { script: 'scr-kept', test: 'tc-kept' }])
    mockFindIdsByApplication.mockImplementation(async (_app: string, among: string[]) => among.filter((id) => id !== 'tc-gone'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await dispatchRerunFromCheckRun('orig-f-3', 'failed-only')
      expect(mockFindIdsByApplication).toHaveBeenCalledWith('app-1', ['tc-kept'])
      expect(startedWith()).toEqual(['tc-kept'])
      expect(warn.mock.calls.some((c) => String(c[0]).includes('leaves out 1 failed test(s) deleted since (1 with no script, 0 with no test)'))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('leaves out a test whose script remains but whose test is gone, asking within the run\'s application', async () => {
    firstRun('orig-f-4', [{ script: 'scr-orphan', test: 'tc-gone' }, { script: 'scr-kept', test: 'tc-kept' }])
    mockFindIdsByApplication.mockResolvedValue(['tc-kept'])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await dispatchRerunFromCheckRun('orig-f-4', 'failed-only')
      expect(mockFindIdsByApplication).toHaveBeenCalledWith('app-1', ['tc-gone', 'tc-kept'])
      expect(startedWith()).toEqual(['tc-kept'])
      expect(warn.mock.calls.some((c) => String(c[0]).includes('(0 with no script, 1 with no test)'))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('starts no run, and says why, when every failed test has been deleted', async () => {
    firstRun('orig-f-5', [{ script: 'scr-1', test: 'tc-1' }, { script: 'scr-2' }])
    mockFindIdsByApplication.mockResolvedValue([])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await dispatchRerunFromCheckRun('orig-f-5', 'failed-only')
      expect(mockBuildRunRequest).not.toHaveBeenCalled()
      expect(mockRunRepoCreate).not.toHaveBeenCalled()
      expect(mockStartTestRun).not.toHaveBeenCalled()
      expect(warn.mock.calls.some((c) => String(c[0]).includes('every failed test has been deleted since — skipping'))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('starts no run, and says why, when no failure can be traced to a test', async () => {
    // A legacy run: its execution rows carry no script.
    firstRun('orig-f-6', [{ script: null }])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await dispatchRerunFromCheckRun('orig-f-6', 'failed-only')
      expect(mockStartTestRun).not.toHaveBeenCalled()
      expect(warn.mock.calls.some((c) => String(c[0]).includes('none of its failures could be traced to a test — skipping'))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('pins the failed tests through the builder, so the template\'s current selection cannot veto them', async () => {
    firstRun('orig-f-7', [{ script: 'scr-left', test: 'tc-left-suite' }, { script: 'scr-in', test: 'tc-in-suite' }])
    await dispatchRerunFromCheckRun('orig-f-7', 'failed-only')
    // Handed to the builder as this run's selection, not written over its
    // answer; the builder's own tests cover that a suite edit, an archived
    // suite or an emptied list no longer refuses them.
    expect(mockBuildRunRequest.mock.calls[0]![2]).toEqual({ pinnedTestCaseIds: ['tc-left-suite', 'tc-in-suite'] })
    expect(startedWith()).toEqual(['tc-left-suite', 'tc-in-suite'])
  })

  it('leaves out a failing sign-in helper', async () => {
    firstRun('orig-f-8', [
      { script: 'scr-login', test: 'tc-login-fixture', file: '/runs/r/tests/_fixtures/admin.spec.ts' },
      { script: 'scr-a', test: 'tc-a' },
    ])
    await dispatchRerunFromCheckRun('orig-f-8', 'failed-only')
    expect(startedWith()).toEqual(['tc-a'])
  })

  it('names a spec\'s test once when several of its inner tests failed', async () => {
    firstRun('orig-f-9', [
      { script: 'scr-spec', test: 'tc-spec' },
      { script: 'scr-spec', test: 'tc-spec' },
      { script: 'scr-b', test: 'tc-b' },
    ])
    await dispatchRerunFromCheckRun('orig-f-9', 'failed-only')
    expect(mockFindScriptsByIds).toHaveBeenCalledWith(['scr-spec', 'scr-b'])
    expect(startedWith()).toEqual(['tc-spec', 'tc-b'])
  })

  it('names a test once, and says nothing was left out, when two failed scripts belong to it', async () => {
    firstRun('orig-f-13', [{ script: 'scr-old', test: 'tc-same' }, { script: 'scr-new', test: 'tc-same' }])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await dispatchRerunFromCheckRun('orig-f-13', 'failed-only')
      expect(startedWith()).toEqual(['tc-same'])
      expect(warn.mock.calls.some((c) => String(c[0]).includes('leaves out'))).toBe(false)
    } finally {
      warn.mockRestore()
    }
  })

  it('keeps the order the tests ran in, whatever order the lookups answer in', async () => {
    firstRun('orig-f-10', [{ script: 'scr-b', test: 'tc-b' }, { script: 'scr-a', test: 'tc-a' }, { script: 'scr-c', test: 'tc-c' }])
    mockFindIdsByApplication.mockResolvedValue(['tc-a', 'tc-b', 'tc-c'])
    await dispatchRerunFromCheckRun('orig-f-10', 'failed-only')
    expect(startedWith()).toEqual(['tc-b', 'tc-a', 'tc-c'])
  })

  it('starts no run when a lookup fails, and logs it', async () => {
    firstRun('orig-f-11', [{ script: 'scr-1', test: 'tc-1' }])
    mockOutcomesForRun.mockRejectedValue(new Error('mongo down'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await dispatchRerunFromCheckRun('orig-f-11', 'failed-only')
      expect(mockStartTestRun).not.toHaveBeenCalled()
      expect(error.mock.calls.some((c) => String(c[0]).includes('failed to find the failed tests of run orig-f-11'))).toBe(true)
    } finally {
      error.mockRestore()
    }
  })

  it('reads nothing and pins nothing for a "Re-run all"', async () => {
    firstRun('orig-f-12', [{ script: 'scr-1', test: 'tc-1' }])
    await dispatchRerunFromCheckRun('orig-f-12', 'all')
    expect(mockOutcomesForRun).not.toHaveBeenCalled()
    expect(mockFindIdsByApplication).not.toHaveBeenCalled()
    expect(mockBuildRunRequest.mock.calls[0]![2]).toEqual({})
    expect(startedWith()).toEqual(['tc-1', 'tc-2'])
  })
})
