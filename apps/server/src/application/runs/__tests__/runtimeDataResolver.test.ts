/**
 * runtimeDataResolver — unit tests.
 *
 * Mocks the four repos the resolver orchestrates (runs, testCases,
 * dataBindings, testDataSets) so every branch of the resolution chain
 * is exercised without a Mongo connection — matching the repo-test
 * convention in this codebase. The atomic single-use claim itself is
 * `pickRow`, whose real-Mongo-equivalent atomicity is proven in
 * `testDataSetRepository.test.ts`; here we (a) assert the resolver
 * calls it only on the single-use path, and (b) simulate exhaustion
 * with a stateful `pickRow` mock to prove "N parallel claims over M
 * rows → exactly M succeed, the rest get the structured no-rows error".
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  runFindById: vi.fn<(...a: unknown[]) => unknown>(),
  caseFindById: vi.fn<(...a: unknown[]) => unknown>(),
  findAllByTestCaseId: vi.fn<(...a: unknown[]) => unknown>(),
  findSetById: vi.fn<(...a: unknown[]) => unknown>(),
  pickRow: vi.fn<(...a: unknown[]) => unknown>(),
  addFileCellSnapshots: vi.fn<(...a: unknown[]) => unknown>(),
  getWorkspaceByIdActive: vi.fn<(...a: unknown[]) => unknown>(),
  variantFindById: vi.fn<(...a: unknown[]) => unknown>(),
  materializeRowFiles: vi.fn<(...a: unknown[]) => unknown>(),
}))

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findById: hoisted.runFindById,
  addFileCellSnapshots: hoisted.addFileCellSnapshots,
}))
vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: { findById: hoisted.caseFindById },
}))
vi.mock('@server/domain/dataBindings/index.js', async () => ({
  // The real rule for which link a run reads.
  ...(await import('@server/domain/dataBindings/readByRuns.js')),
  findAllByTestCaseId: hoisted.findAllByTestCaseId,
}))
vi.mock('@server/domain/testDataSets/index.js', () => ({
  findById: hoisted.findSetById,
  pickRow: hoisted.pickRow,
}))
// File-cell materialization deps. The resolver only touches
// these on the file path (a Set with a file column + a row with file
// cells), so the text-only tests above never hit them. `materializeRowFiles`
// is mocked to avoid real S3 / worktree I/O — its own materialization
// correctness is proven in `rowFileMaterialization.test.ts`; here we
// assert the resolver ADAPTS the unified shapes + wires the result.
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getWorkspaceByIdActive: hoisted.getWorkspaceByIdActive,
}))
vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findById: hoisted.variantFindById,
}))
vi.mock('@server/application/runs/rowFileMaterialization.js', () => ({
  materializeRowFiles: hoisted.materializeRowFiles,
}))
// Pure path helpers — mocked so the resolver unit test isn't bound by
// the real worktree-path segment rules (real runIds are hex; the test
// builders use friendly ids). Path correctness is the git layer's own
// concern; here we only need SOME runDir to flow to the materializer.
vi.mock('@server/infrastructure/git/canonicalNames.js', () => ({
  appRepoSlug: () => 'org1-app1',
}))
vi.mock('@server/infrastructure/git/stateLayout.js', () => ({
  getWorktreePath: () => '/run',
}))

import { resolveRuntimeData, resolveRowCount, findBoundColumns } from '@server/application/runs/runtimeDataResolver.js'
import { explorationValues, freshenValue, deriveFreshToken } from '@server/application/runs/freshValue.js'

// ── builders ────────────────────────────────────────────────────────
function run(over: Record<string, unknown> = {}) {
  return { _id: 'run-1', workspaceId: 'ws-1', variantId: 'var-1', ...over }
}
function testCase(over: Record<string, unknown> = {}) {
  return { _id: 'tc-1', name: 'Submit application', type: 'test', testScriptId: 'sc-1', workspaceId: 'ws-1', variantId: 'var-1', ...over }
}
function binding(over: Record<string, unknown> = {}) {
  return {
    _id: 'b-1', scriptId: 'sc-1', setId: 'set-1', consumption: 'reusable',
    archived: false, wasOrphaned: false, fieldMappings: {}, ...over,
  }
}
function set(over: Record<string, unknown> = {}) {
  return {
    _id: 'set-1', workspaceId: 'ws-1', name: 'Customers',
    columns: [
      { name: '$CONSUMED', type: 'boolean', system: true, sensitive: false },
      { name: 'organizationName', type: 'string', system: false, sensitive: false },
      { name: 'plan', type: 'string', system: false, sensitive: false, default: 'free' },
    ],
    rows: [
      { id: 'r1', values: { organizationName: 'Acme' }, consumed: false },
      { id: 'r2', values: { organizationName: 'Northside', plan: 'pro' }, consumed: false },
    ],
    ...over,
  }
}

/** Wire the full happy chain; individual tests override one link. */
function wireHappy(opts: { consumption?: string } = {}) {
  hoisted.runFindById.mockResolvedValue(run())
  hoisted.caseFindById.mockResolvedValue(testCase())
  hoisted.findAllByTestCaseId.mockResolvedValue([binding({ consumption: opts.consumption ?? 'reusable' })])
  hoisted.findSetById.mockResolvedValue(set())
}

beforeEach(() => {
  hoisted.runFindById.mockReset()
  hoisted.caseFindById.mockReset()
  hoisted.findAllByTestCaseId.mockReset()
  hoisted.findSetById.mockReset()
  hoisted.pickRow.mockReset()
  hoisted.addFileCellSnapshots.mockReset()
  hoisted.getWorkspaceByIdActive.mockReset()
  hoisted.variantFindById.mockReset()
  hoisted.materializeRowFiles.mockReset()
})

describe('findBoundColumns', () => {
  it("returns the columns of the test's one bound set, by name", async () => {
    wireHappy()
    const cols = await findBoundColumns('ws-1', 'tc-1')
    expect([...cols!.keys()]).toEqual(['$CONSUMED', 'organizationName', 'plan'])
    expect(hoisted.findAllByTestCaseId).toHaveBeenCalledWith('ws-1', 'tc-1')
  })

  it('returns null when the test has no usable binding yet', async () => {
    hoisted.findAllByTestCaseId.mockResolvedValue([binding({ archived: true })])
    expect(await findBoundColumns('ws-1', 'tc-1')).toBeNull()
    expect(hoisted.findSetById).not.toHaveBeenCalled()
  })
})

describe('resolveRuntimeData', () => {
  it('reusable: returns the first row, applies column defaults, excludes system columns, no claim', async () => {
    wireHappy({ consumption: 'reusable' })
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toEqual({ kind: 'ok', values: { organizationName: 'Acme', plan: 'free' } })
    expect(hoisted.pickRow).not.toHaveBeenCalled()
  })

  it('single-use: claims the next Ready row via pickRow', async () => {
    wireHappy({ consumption: 'single-use' })
    hoisted.pickRow.mockResolvedValueOnce({ id: 'r2', values: { organizationName: 'Northside', plan: 'pro' }, consumed: true })
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toEqual({ kind: 'ok', values: { organizationName: 'Northside', plan: 'pro' } })
    expect(hoisted.pickRow).toHaveBeenCalledWith('ws-1', 'set-1')
  })

  it('rowIndex: returns row i untouched, never claims', async () => {
    wireHappy({ consumption: 'single-use' })
    const r = await resolveRuntimeData('run-1', 'tc-1', { rowIndex: 1 })
    expect(r).toEqual({ kind: 'ok', values: { organizationName: 'Northside', plan: 'pro' } })
    expect(hoisted.pickRow).not.toHaveBeenCalled()
  })

  it("a row a form should refuse also gives the field it breaks and the rule, each row its own", async () => {
    wireHappy()
    hoisted.findSetById.mockResolvedValue(set({
      refusedRowsOf: 'set-main',
      columns: [
        { name: 'organizationName', type: 'string', system: false, sensitive: false, formField: { path: 'org--name', pageId: 'org--name-input' } },
        { name: 'plan', type: 'string', system: false, sensitive: false, default: 'free', formField: { path: 'plan' } },
      ],
      rows: [
        { id: 'r1', values: { organizationName: '', plan: 'pro' }, consumed: false, refusal: { path: 'org--name', rule: 'required' } },
        { id: 'r2', values: { organizationName: 'Acme', plan: 'gold' }, consumed: false, refusal: { path: 'plan', rule: 'notAllowed' } },
        // A row the tester added: no field, so the test checks only that the form refuses it.
        { id: 'r3', values: { organizationName: 'Acme', plan: 'pro' }, consumed: false },
      ],
    }))
    // An empty cell stays empty: a column default never fills a row's broken cell.
    expect(await resolveRuntimeData('run-1', 'tc-1', { rowIndex: 0 })).toEqual({
      kind: 'ok', values: { organizationName: '', plan: 'pro', $refusedField: 'org--name-input', $refusedRule: 'required' },
    })
    // With no id on the page, the column name.
    expect(await resolveRuntimeData('run-1', 'tc-1', { rowIndex: 1 })).toEqual({
      kind: 'ok', values: { organizationName: 'Acme', plan: 'gold', $refusedField: 'plan', $refusedRule: 'notAllowed' },
    })
    expect(await resolveRuntimeData('run-1', 'tc-1', { rowIndex: 2 })).toEqual({
      kind: 'ok', values: { organizationName: 'Acme', plan: 'pro' },
    })
  })

  it('rowIndex out of range → structured row-out-of-range error', async () => {
    wireHappy()
    const r = await resolveRuntimeData('run-1', 'tc-1', { rowIndex: 9 })
    expect(r).toMatchObject({ kind: 'error', code: 'row-out-of-range' })
  })

  // "New value each run" columns. Exercises the real
  // freshValue helper end-to-end through the resolver (not mocked) so
  // the shape-preservation + determinism contract is proven where it
  // actually runs.
  describe('freshPerRun columns', () => {
    function wireFresh(over: Record<string, unknown> = {}) {
      hoisted.runFindById.mockResolvedValue(run())
      hoisted.caseFindById.mockResolvedValue(testCase())
      hoisted.findAllByTestCaseId.mockResolvedValue([binding()])
      hoisted.findSetById.mockResolvedValue(set({
        columns: [
          { name: '$CONSUMED', type: 'boolean', system: true, sensitive: false },
          { name: 'username', type: 'string', system: false, sensitive: false, freshPerRun: true },
          { name: 'email', type: 'string', system: false, sensitive: false, freshPerRun: true },
          { name: 'accountId', type: 'number', system: false, sensitive: false, freshPerRun: true },
          { name: 'plan', type: 'string', system: false, sensitive: false, default: 'free' },
        ],
        rows: [{ id: 'r1', values: { username: 'testuser123', email: 'qa@acme.io', accountId: '1000' }, consumed: false }],
        ...over,
      }))
    }

    it('freshens flagged columns shape-preservingly; leaves unflagged columns alone', async () => {
      wireFresh()
      const r = await resolveRuntimeData('run-1', 'tc-1') as { kind: string; values: Record<string, string> }
      expect(r.kind).toBe('ok')
      // string → suffixed, seed still recognizable
      expect(r.values.username).toMatch(/^testuser123-[a-z0-9]{1,6}$/)
      // email → plus-addressed local part, domain preserved (still a valid email)
      expect(r.values.email).toMatch(/^qa\+[a-z0-9]+@acme\.io$/)
      // number → still a parseable number
      expect(r.values.accountId).toMatch(/^1000\d+$/)
      expect(Number.isFinite(Number(r.values.accountId))).toBe(true)
      // unflagged default column untouched
      expect(r.values.plan).toBe('free')
    })

    it('is stable within a run and across a retry (same runId), but differs across runs', async () => {
      wireFresh()
      const a = await resolveRuntimeData('run-1', 'tc-1') as { values: Record<string, string> }
      const retry = await resolveRuntimeData('run-1', 'tc-1') as { values: Record<string, string> }
      const other = await resolveRuntimeData('run-2', 'tc-1') as { values: Record<string, string> }
      expect(retry.values.username).toBe(a.values.username) // same run → identical
      expect(other.values.username).not.toBe(a.values.username) // different run → different
    })

    it('gives a heal check pass its own values, and the first pass exactly the values it had', async () => {
      wireFresh()
      const first = await resolveRuntimeData('run-1', 'tc-1') as { values: Record<string, string> }
      const heal1 = await resolveRuntimeData('run-1', 'tc-1', { pass: 'heal-1' }) as { values: Record<string, string> }
      const heal2 = await resolveRuntimeData('run-1', 'tc-1', { pass: 'heal-2' }) as { values: Record<string, string> }
      // The first pass's token is unchanged: run, column and row only.
      const today = freshenValue('testuser123', 'string', deriveFreshToken(['run-1', 'username', 'r1']))
      expect(first.values.username).toBe(today)
      expect(heal1.values.username).not.toBe(first.values.username)
      expect(heal2.values.username).not.toBe(heal1.values.username)
      expect(heal2.values.username).not.toBe(first.values.username)
      // Still shape-preserving on a check pass.
      expect(heal1.values.email).toMatch(/^qa\+[a-z0-9]+@acme\.io$/)
    })

    it('gives the same value twice within a pass for a reusable row and for a pinned row', async () => {
      wireFresh()
      const a = await resolveRuntimeData('run-1', 'tc-1', { pass: 'heal-1' }) as { values: Record<string, string> }
      const retry = await resolveRuntimeData('run-1', 'tc-1', { pass: 'heal-1' }) as { values: Record<string, string> }
      expect(retry.values.username).toBe(a.values.username)

      const pinned = await resolveRuntimeData('run-1', 'tc-1', { rowIndex: 0, pass: 'heal-1' }) as { values: Record<string, string> }
      const pinnedAgain = await resolveRuntimeData('run-1', 'tc-1', { rowIndex: 0, pass: 'heal-1' }) as { values: Record<string, string> }
      expect(pinnedAgain.values.username).toBe(pinned.values.username)
    })

    it("gives a single-use set's second claim in a pass its new row's value", async () => {
      // A retry in a new worker asks again, and a single-use set claims
      // another row; the row is part of the token, so its value differs.
      wireFresh()
      hoisted.findAllByTestCaseId.mockResolvedValue([binding({ consumption: 'single-use' })])
      hoisted.pickRow
        .mockResolvedValueOnce({ id: 'r1', values: { username: 'testuser123' }, consumed: false })
        .mockResolvedValueOnce({ id: 'r2', values: { username: 'testuser123' }, consumed: false })
      const a = await resolveRuntimeData('run-1', 'tc-1', { pass: 'heal-1' }) as { values: Record<string, string> }
      const b = await resolveRuntimeData('run-1', 'tc-1', { pass: 'heal-1' }) as { values: Record<string, string> }
      expect(b.values.username).not.toBe(a.values.username)
    })

    it("gives writing a value to type that differs from the one the same run's script types", async () => {
      wireFresh()
      const r = await resolveRuntimeData('run-1', 'tc-1') as { values: Record<string, string> }
      const explore = explorationValues(
        [{ key: 'username', value: 'testuser123', source: 'fill' }],
        await findBoundColumns('ws-1', 'tc-1'),
        ['run-1', 'tc-1'],
      )
      expect(explore.get('username')).toMatch(/^testuser123-[a-z0-9]{1,6}$/)
      expect(explore.get('username')).not.toBe(r.values.username)
    })

    it('produces a value even when the flagged column has no seed', async () => {
      wireFresh({ rows: [{ id: 'r1', values: {}, consumed: false }] })
      const r = await resolveRuntimeData('run-1', 'tc-1') as { values: Record<string, string> }
      expect(r.values.username).toMatch(/^val-[a-z0-9]{1,6}$/)
    })
  })

  it('fixture test → no-test-data (not an error)', async () => {
    hoisted.runFindById.mockResolvedValue(run())
    hoisted.caseFindById.mockResolvedValue(testCase({ type: 'fixture' }))
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toEqual({ kind: 'no-test-data' })
    expect(hoisted.findAllByTestCaseId).not.toHaveBeenCalled()
  })

  it('run not found → structured run-not-found', async () => {
    hoisted.runFindById.mockResolvedValue(null)
    const r = await resolveRuntimeData('run-x', 'tc-1')
    expect(r).toMatchObject({ kind: 'error', code: 'run-not-found' })
  })

  it('test not found → structured test-not-found naming the id', async () => {
    hoisted.runFindById.mockResolvedValue(run())
    hoisted.caseFindById.mockResolvedValue(null)
    const r = await resolveRuntimeData('run-1', 'tc-x')
    expect(r).toMatchObject({ kind: 'error', code: 'test-not-found' })
    expect((r as { message: string }).message).toContain('tc-x')
  })

  it('test belonging to a different variant → test-not-found (tenancy seam, no foreign-test leak)', async () => {
    hoisted.runFindById.mockResolvedValue(run({ variantId: 'var-1' }))
    hoisted.caseFindById.mockResolvedValue(testCase({ variantId: 'var-OTHER' }))
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toMatchObject({ kind: 'error', code: 'test-not-found' })
    // never reached the binding/set lookups
    expect(hoisted.findAllByTestCaseId).not.toHaveBeenCalled()
  })

  // A run's variant could be changed through the run update route before
  // it kept to `status`: the run then names another workspace's variant,
  // and that workspace's tests match it. The workspace still doesn't.
  it("test in another workspace, even on the run's variant → test-not-found", async () => {
    hoisted.runFindById.mockResolvedValue(run({ workspaceId: 'ws-1', variantId: 'var-1' }))
    hoisted.caseFindById.mockResolvedValue(testCase({ workspaceId: 'ws-OTHER', variantId: 'var-1' }))
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toMatchObject({ kind: 'error', code: 'test-not-found' })
    expect(hoisted.findAllByTestCaseId).not.toHaveBeenCalled()
  })

  it('zero usable bindings → no-binding', async () => {
    hoisted.runFindById.mockResolvedValue(run())
    hoisted.caseFindById.mockResolvedValue(testCase())
    hoisted.findAllByTestCaseId.mockResolvedValue([])
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toMatchObject({ kind: 'error', code: 'no-binding' })
  })

  it('archived / orphaned bindings are filtered out → no-binding', async () => {
    hoisted.runFindById.mockResolvedValue(run())
    hoisted.caseFindById.mockResolvedValue(testCase())
    hoisted.findAllByTestCaseId.mockResolvedValue([
      binding({ archived: true }),
      binding({ _id: 'b-2', wasOrphaned: true, setId: null }),
    ])
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toMatchObject({ kind: 'error', code: 'no-binding' })
  })

  it('more than one usable binding → ambiguous-binding (defense-in-depth over the unique index)', async () => {
    hoisted.runFindById.mockResolvedValue(run())
    hoisted.caseFindById.mockResolvedValue(testCase())
    hoisted.findAllByTestCaseId.mockResolvedValue([binding(), binding({ _id: 'b-2', setId: 'set-2' })])
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toMatchObject({ kind: 'error', code: 'ambiguous-binding' })
  })

  it('bound set gone → set-missing', async () => {
    hoisted.runFindById.mockResolvedValue(run())
    hoisted.caseFindById.mockResolvedValue(testCase())
    hoisted.findAllByTestCaseId.mockResolvedValue([binding()])
    hoisted.findSetById.mockResolvedValue(null)
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toMatchObject({ kind: 'error', code: 'set-missing' })
  })

  it('single-use with no rows left → no-rows-left', async () => {
    wireHappy({ consumption: 'single-use' })
    hoisted.pickRow.mockResolvedValueOnce(null)
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toMatchObject({ kind: 'error', code: 'no-rows-left' })
  })

  it('reusable with an empty set → set-empty', async () => {
    hoisted.runFindById.mockResolvedValue(run())
    hoisted.caseFindById.mockResolvedValue(testCase())
    hoisted.findAllByTestCaseId.mockResolvedValue([binding({ consumption: 'reusable' })])
    hoisted.findSetById.mockResolvedValue(set({ rows: [] }))
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toMatchObject({ kind: 'error', code: 'set-empty' })
  })

  it('single-use with a zero-row set → set-empty (not no-rows-left), never calls pickRow', async () => {
    hoisted.runFindById.mockResolvedValue(run())
    hoisted.caseFindById.mockResolvedValue(testCase())
    hoisted.findAllByTestCaseId.mockResolvedValue([binding({ consumption: 'single-use' })])
    hoisted.findSetById.mockResolvedValue(set({ rows: [] }))
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toMatchObject({ kind: 'error', code: 'set-empty' })
    expect(hoisted.pickRow).not.toHaveBeenCalled()
  })

  it('N parallel single-use claims over M rows → exactly M succeed, the rest get no-rows-left', async () => {
    hoisted.runFindById.mockResolvedValue(run())
    hoisted.caseFindById.mockResolvedValue(testCase())
    hoisted.findAllByTestCaseId.mockResolvedValue([binding({ consumption: 'single-use' })])
    hoisted.findSetById.mockResolvedValue(set())
    // Stateful pickRow: pops from a shared M-row pool, like the atomic
    // findOneAndUpdate would — once empty, returns null (exhausted).
    const pool = ['r1', 'r2', 'r3'] // M = 3
    hoisted.pickRow.mockImplementation(async () => {
      const id = pool.shift()
      return id ? { id, values: { organizationName: id } } : null
    })

    const N = 7
    const results = await Promise.all(
      Array.from({ length: N }, () => resolveRuntimeData('run-1', 'tc-1')),
    )
    const ok = results.filter((r) => r.kind === 'ok')
    const exhausted = results.filter((r) => r.kind === 'error' && r.code === 'no-rows-left')
    expect(ok).toHaveLength(3)
    expect(exhausted).toHaveLength(N - 3)
    // No row claimed twice.
    const claimed = ok.map((r) => (r.kind === 'ok' ? r.values.organizationName : ''))
    expect(new Set(claimed).size).toBe(3)
  })
})

describe('resolveRuntimeData — file cells', () => {
  const fileRef = {
    sha256: 'abc123', size: 1024, originalName: 'logo.png',
    detectedMime: 'image/png', uploadedMime: 'image/png',
    scanResult: 'clean' as const, scanProvider: 'test', uploadedAt: new Date('2026-01-01'),
  }
  const runtime = {
    path: '/run/.shared-set-files/abc123/logo.png',
    originalName: 'logo.png', mimeType: 'image/png', size: 1024, sha256: 'abc123',
  }
  /** A Set with one text column + one file column; the row carries a
   * file cell keyed by the file column's stable id (the unified shape). */
  function setWithFile() {
    return set({
      columns: [
        { name: '$CONSUMED', type: 'boolean', system: true, sensitive: false },
        { name: 'organizationName', type: 'string', system: false, sensitive: false },
        { id: 'col-doc', name: 'document', type: 'file', system: false, sensitive: false },
      ],
      rows: [
        { id: 'r1', values: { organizationName: 'Acme' }, fileValues: { 'col-doc': fileRef }, consumed: false },
      ],
    })
  }
  function wireFile(consumption = 'reusable') {
    hoisted.runFindById.mockResolvedValue(run())
    hoisted.caseFindById.mockResolvedValue(testCase())
    hoisted.findAllByTestCaseId.mockResolvedValue([binding({ consumption })])
    hoisted.findSetById.mockResolvedValue(setWithFile())
    hoisted.getWorkspaceByIdActive.mockResolvedValue({ _id: 'ws-1', orgId: 'org-1' })
    hoisted.variantFindById.mockResolvedValue({ _id: 'var-1', applicationId: 'app-1', workspaceId: 'ws-1' })
    hoisted.materializeRowFiles.mockResolvedValue({
      fileValues: { document: runtime },
      snapshotEntries: [{ testCaseId: 'tc-1', setId: 'set-1', columnId: 'col-doc', columnName: 'document', file: fileRef }],
    })
  }

  it('materializes the row file cell → returns it under `files`, keeps it out of `values`', async () => {
    wireFile('reusable')
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toEqual({
      kind: 'ok',
      values: { organizationName: 'Acme' }, // file column is NOT a string value
      files: { document: runtime },
    })
  })

  it('adapts unified shapes: remaps columnId→name and wraps the bare ref as { files: [ref] }', async () => {
    wireFile('reusable')
    await resolveRuntimeData('run-1', 'tc-1')
    expect(hoisted.materializeRowFiles).toHaveBeenCalledTimes(1)
    const arg = hoisted.materializeRowFiles.mock.calls[0]![0] as {
      setId: string; rowId: string; orgId: string
      rowFileCells: Record<string, unknown>; columnDefs: unknown[]
    }
    expect(arg.setId).toBe('set-1')
    expect(arg.rowId).toBe('r1')
    expect(arg.orgId).toBe('org-1')
    expect(arg.rowFileCells).toEqual({ document: { files: [fileRef] } })
    expect(arg.columnDefs).toEqual([{ id: 'col-doc', name: 'document', type: 'file' }])
  })

  it('snapshots the materialized refs onto the run (replay reproducibility)', async () => {
    wireFile('reusable')
    await resolveRuntimeData('run-1', 'tc-1')
    expect(hoisted.addFileCellSnapshots).toHaveBeenCalledWith('run-1', [
      { testCaseId: 'tc-1', setId: 'set-1', columnId: 'col-doc', columnName: 'document', file: fileRef },
    ])
  })

  it('single-use also materializes the CLAIMED row (claim-at-resolve)', async () => {
    wireFile('single-use')
    hoisted.pickRow.mockResolvedValueOnce({ id: 'r1', values: { organizationName: 'Acme' }, fileValues: { 'col-doc': fileRef }, consumed: true })
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toMatchObject({ kind: 'ok', files: { document: runtime } })
    expect(hoisted.pickRow).toHaveBeenCalled()
  })

  it('text-only Set → no materialization, no `files` key', async () => {
    wireHappy({ consumption: 'reusable' })
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).not.toHaveProperty('files')
    expect(hoisted.materializeRowFiles).not.toHaveBeenCalled()
  })

  it('materialization failure → structured file-materialization-failed error (named, not a bare 500)', async () => {
    wireFile('reusable')
    hoisted.materializeRowFiles.mockRejectedValueOnce(new Error('checksum mismatch'))
    const r = await resolveRuntimeData('run-1', 'tc-1')
    expect(r).toMatchObject({ kind: 'error', code: 'file-materialization-failed' })
  })
})

describe('resolveRowCount (the all-rows loop bound)', () => {
  beforeEach(() => {
    for (const m of Object.values(hoisted)) m.mockReset()
  })

  it('returns the bound set\'s row count for a data-driven test', async () => {
    wireHappy() // set() has 2 rows
    expect(await resolveRowCount('run-1', 'tc-1')).toBe(2)
  })

  it('returns 0 for a fixture (runs once, never errors)', async () => {
    hoisted.runFindById.mockResolvedValue(run())
    hoisted.caseFindById.mockResolvedValue(testCase({ type: 'fixture' }))
    expect(await resolveRowCount('run-1', 'tc-1')).toBe(0)
    // Never reaches the binding/set lookups.
    expect(hoisted.findAllByTestCaseId).not.toHaveBeenCalled()
  })

  it('returns 0 when the run is unknown', async () => {
    hoisted.runFindById.mockResolvedValue(null)
    expect(await resolveRowCount('run-x', 'tc-1')).toBe(0)
  })

  it('returns 0 on a variant-tenancy mismatch', async () => {
    hoisted.runFindById.mockResolvedValue(run({ variantId: 'var-1' }))
    hoisted.caseFindById.mockResolvedValue(testCase({ variantId: 'var-OTHER' }))
    expect(await resolveRowCount('run-1', 'tc-1')).toBe(0)
  })

  it('returns 0 when the test has no usable binding', async () => {
    hoisted.runFindById.mockResolvedValue(run())
    hoisted.caseFindById.mockResolvedValue(testCase())
    hoisted.findAllByTestCaseId.mockResolvedValue([binding({ wasOrphaned: true })])
    expect(await resolveRowCount('run-1', 'tc-1')).toBe(0)
  })

  it('returns 0 when the bound set is missing', async () => {
    hoisted.runFindById.mockResolvedValue(run())
    hoisted.caseFindById.mockResolvedValue(testCase())
    hoisted.findAllByTestCaseId.mockResolvedValue([binding()])
    hoisted.findSetById.mockResolvedValue(null)
    expect(await resolveRowCount('run-1', 'tc-1')).toBe(0)
  })

  it('returns 0 for an empty set (no rows to cover)', async () => {
    wireHappy()
    hoisted.findSetById.mockResolvedValue(set({ rows: [] }))
    expect(await resolveRowCount('run-1', 'tc-1')).toBe(0)
  })
})
