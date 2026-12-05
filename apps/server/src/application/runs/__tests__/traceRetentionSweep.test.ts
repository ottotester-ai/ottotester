/**
 * traceRetentionSweep handler tests.
 *
 * Mocks the domain reads (TestRun, Workspace), the resolvers, and the
 * artifact store at the module boundary so the pass runs without Mongo
 * or a real store. Pins the load-bearing contracts:
 *   1. each aged, unpruned run gets a `deleteTraces` + a `tracesPrunedAt`
 *      stamp, in that order (delete-then-stamp so a crash is re-tryable);
 *   2. a per-run failure is swallowed — the run stays unstamped and the
 *      pass keeps going;
 *   3. a run whose workspace has no orgId is skipped, not deleted;
 *   4. on disk (the store does not expire runs itself), finished runs past
 *      the age limit get a `deleteRun` + an `artifactsDeletedAt` stamp;
 *      on S3 no whole run is deleted.
 * The real-database version of the disk pass lives in
 * `runFileCleanup.integration.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const hoisted = vi.hoisted(() => ({
  find: vi.fn(),
  updateOne: vi.fn(async (_filter: { _id: string }, _update: unknown) => ({})),
  findById: vi.fn(),
  deleteTraces: vi.fn(async () => undefined),
  deleteRun: vi.fn(async () => undefined),
  expiresRunsItself: true,
  resolveTraceRetentionDays: vi.fn(() => 60 as number),
  resolveRunArtifactMaxAgeDays: vi.fn(() => 90 as number),
}))

vi.mock('@server/db/models/TestRun.js', () => ({
  TestRun: { find: hoisted.find, updateOne: hoisted.updateOne },
}))
vi.mock('@server/db/models/Workspace.js', () => ({
  Workspace: { findById: hoisted.findById },
}))
vi.mock('@server/db/models/AppSettings.js', () => ({
  resolveTraceRetentionDays: () => hoisted.resolveTraceRetentionDays(),
  resolveRunArtifactMaxAgeDays: () => hoisted.resolveRunArtifactMaxAgeDays(),
}))
vi.mock('@server/infrastructure/runArtifacts/index.js', () => ({
  getRunArtifactStore: () => ({
    expiresRunsItself: hoisted.expiresRunsItself,
    deleteTraces: hoisted.deleteTraces,
    deleteRun: hoisted.deleteRun,
  }),
}))

import { runTraceRetentionSweep } from '@server/application/runs/traceRetentionSweep.js'

interface RunRow {
  _id: string
  workspaceId: string
  applicationId: string
  variantId: string
}

/** A `TestRun.find(...).lean().cursor()` chain that async-iterates `rows`. */
function cursorOf(rows: RunRow[]) {
  return {
    lean: () => ({
      cursor: () => ({
        async *[Symbol.asyncIterator]() {
          for (const r of rows) yield r
        },
      }),
    }),
  }
}

/** Wire `TestRun.find` to async-iterate `rows` for every query. */
function mockCursor(rows: RunRow[]): void {
  hoisted.find.mockReturnValue(cursorOf(rows))
}

/** Wire the trace pass and the whole-run pass to separate row sets,
 * told apart by the stamp field each query filters on. */
function mockPasses(traceRows: RunRow[], oldRows: RunRow[]): void {
  hoisted.find.mockImplementation((filter: Record<string, unknown>) =>
    cursorOf('artifactsDeletedAt' in filter ? oldRows : traceRows),
  )
}

/** Wire `Workspace.findById(id).select('orgId').lean()` per workspace. */
function mockWorkspaces(orgIdByWs: Record<string, string | null>): void {
  hoisted.findById.mockImplementation((id: string) => ({
    select: () => ({
      lean: async () =>
        orgIdByWs[id] === undefined ? null : { orgId: orgIdByWs[id] },
    }),
  }))
}

function row(id: string, ws = 'ws-1'): RunRow {
  return { _id: id, workspaceId: ws, applicationId: 'app-1', variantId: 'var-1' }
}

const log = vi.fn()

describe('runTraceRetentionSweep', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    hoisted.expiresRunsItself = true
    hoisted.resolveTraceRetentionDays.mockReturnValue(60)
    hoisted.resolveRunArtifactMaxAgeDays.mockReturnValue(90)
    hoisted.updateOne.mockResolvedValue({})
    hoisted.deleteTraces.mockResolvedValue(undefined)
    hoisted.deleteRun.mockResolvedValue(undefined)
  })
  afterEach(() => vi.clearAllMocks())

  it('queries terminal runs older than the window AND not yet pruned', async () => {
    mockCursor([])
    mockWorkspaces({})
    const now = new Date('2026-06-10T00:00:00Z')
    await runTraceRetentionSweep(log, now)

    const [filter] = hoisted.find.mock.calls[0]!
    // 60-day window back from `now`.
    expect(filter.startedAt.$lt).toEqual(new Date('2026-04-11T00:00:00Z'))
    // Only terminal runs (completedAt present) are eligible.
    expect(filter.completedAt).toEqual({ $exists: true })
    expect(filter.tracesPrunedAt).toEqual({ $exists: false })
  })

  it('deletes traces then stamps each aged run', async () => {
    mockCursor([row('run-1'), row('run-2')])
    mockWorkspaces({ 'ws-1': 'org-1' })
    const now = new Date('2026-06-10T00:00:00Z')

    const result = await runTraceRetentionSweep(log, now)

    expect(result.runsScanned).toBe(2)
    expect(result.runsPruned).toBe(2)
    expect(result.windowDays).toBe(60)
    expect(hoisted.deleteTraces).toHaveBeenCalledTimes(2)
    expect(hoisted.deleteTraces).toHaveBeenCalledWith({
      orgId: 'org-1',
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'var-1',
      runId: 'run-1',
    })
    expect(hoisted.updateOne).toHaveBeenCalledWith(
      { _id: 'run-1' },
      { $set: { tracesPrunedAt: now } },
    )
  })

  it('does NOT stamp a run whose deleteTraces throws (stays re-tryable)', async () => {
    mockCursor([row('run-ok'), row('run-bad'), row('run-ok-2')])
    mockWorkspaces({ 'ws-1': 'org-1' })
    hoisted.deleteTraces
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('S3 throttled'))
      .mockResolvedValueOnce(undefined)

    const result = await runTraceRetentionSweep(log, new Date('2026-06-10T00:00:00Z'))

    // All three inspected; only the two successes stamped.
    expect(result.runsScanned).toBe(3)
    expect(result.runsPruned).toBe(2)
    const stampedIds = hoisted.updateOne.mock.calls.map((c) => c[0]._id)
    expect(stampedIds).toEqual(['run-ok', 'run-ok-2'])
  })

  it('skips a run whose workspace has no orgId (no delete, no stamp)', async () => {
    mockCursor([row('run-orphan')])
    mockWorkspaces({ 'ws-1': null })

    const result = await runTraceRetentionSweep(log, new Date('2026-06-10T00:00:00Z'))

    expect(result.runsScanned).toBe(1)
    expect(result.runsPruned).toBe(0)
    expect(hoisted.deleteTraces).not.toHaveBeenCalled()
    expect(hoisted.updateOne).not.toHaveBeenCalled()
  })

  it('resolves each workspace orgId once and caches it across runs', async () => {
    mockCursor([row('r1'), row('r2'), row('r3')])
    mockWorkspaces({ 'ws-1': 'org-1' })

    await runTraceRetentionSweep(log, new Date('2026-06-10T00:00:00Z'))

    // Three runs, one workspace → exactly one Workspace lookup.
    expect(hoisted.findById).toHaveBeenCalledTimes(1)
  })

  describe('whole-run pass', () => {
    it('on S3 (the store expires runs itself) deletes no whole runs', async () => {
      hoisted.expiresRunsItself = true
      mockPasses([], [row('old-1')])
      mockWorkspaces({ 'ws-1': 'org-1' })

      const result = await runTraceRetentionSweep(log, new Date('2026-06-10T00:00:00Z'))

      expect(hoisted.find).toHaveBeenCalledTimes(1)
      expect(hoisted.deleteRun).not.toHaveBeenCalled()
      expect(result.runsDeleted).toBe(0)
      expect(result.maxAgeDays).toBeNull()
    })

    it('on disk, queries finished runs older than the age limit and not yet deleted', async () => {
      hoisted.expiresRunsItself = false
      mockPasses([], [])
      mockWorkspaces({})
      const now = new Date('2026-06-10T00:00:00Z')

      await runTraceRetentionSweep(log, now)

      expect(hoisted.find).toHaveBeenCalledTimes(2)
      const [filter] = hoisted.find.mock.calls[1]!
      // 90-day age limit back from `now`, by the run's start time.
      expect(filter.startedAt.$lt).toEqual(new Date('2026-03-12T00:00:00Z'))
      expect(filter.completedAt).toEqual({ $exists: true })
      // A run already deleted is never picked up again, so a second
      // pass is a no-op.
      expect(filter.artifactsDeletedAt).toEqual({ $exists: false })
      // Independent of whether its traces were pruned.
      expect(filter).not.toHaveProperty('tracesPrunedAt')
    })

    it('on disk, deletes each old run then stamps artifactsDeletedAt', async () => {
      hoisted.expiresRunsItself = false
      mockPasses([], [row('old-1'), row('old-2')])
      mockWorkspaces({ 'ws-1': 'org-1' })
      const now = new Date('2026-06-10T00:00:00Z')

      const result = await runTraceRetentionSweep(log, now)

      expect(hoisted.deleteRun).toHaveBeenCalledTimes(2)
      expect(hoisted.deleteRun).toHaveBeenCalledWith({
        orgId: 'org-1',
        workspaceId: 'ws-1',
        applicationId: 'app-1',
        variantId: 'var-1',
        runId: 'old-1',
      })
      expect(hoisted.updateOne).toHaveBeenCalledWith(
        { _id: 'old-1' },
        { $set: { artifactsDeletedAt: now } },
      )
      expect(result.oldRunsScanned).toBe(2)
      expect(result.runsDeleted).toBe(2)
      expect(result.maxAgeDays).toBe(90)
    })

    it('leaves a run whose delete failed unstamped, so the next pass retries it', async () => {
      hoisted.expiresRunsItself = false
      mockPasses([], [row('old-bad'), row('old-ok')])
      mockWorkspaces({ 'ws-1': 'org-1' })
      hoisted.deleteRun
        .mockRejectedValueOnce(new Error('EBUSY'))
        .mockResolvedValueOnce(undefined)

      const result = await runTraceRetentionSweep(log, new Date('2026-06-10T00:00:00Z'))

      expect(result.runsDeleted).toBe(1)
      const stamped = hoisted.updateOne.mock.calls.map((c) => c[0]._id)
      expect(stamped).toEqual(['old-ok'])
    })

    it('looks each workspace up once across both passes', async () => {
      hoisted.expiresRunsItself = false
      mockPasses([row('t1')], [row('o1')])
      mockWorkspaces({ 'ws-1': 'org-1' })

      await runTraceRetentionSweep(log, new Date('2026-06-10T00:00:00Z'))

      expect(hoisted.findById).toHaveBeenCalledTimes(1)
    })
  })
})
