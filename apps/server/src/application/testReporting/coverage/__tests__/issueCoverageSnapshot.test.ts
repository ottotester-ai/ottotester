/**
 * Tests for the coverage writer at run completion and the recounted
 * trend reader, with the BI models and the unit-state read mocked.
 *
 * Pinned guarantees:
 *   - the writer is BEST-EFFORT: a failure in the read or any write is
 *     swallowed (logged), never thrown, so it can never fail the run;
 *   - the totals and the unit rows come from ONE unit-state read;
 *   - the capture record is written after the unit rows and only when
 *     they all landed; a run with no units still gets a record of zero;
 *   - the trend recounts saved units with today's membership rule and
 *     draws a run only when its record's count matches the rows.
 *
 * The real-database side (unique key, a part-way failure, the recount
 * scenarios) is in `issueCoverageTrend.integration.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { CoverageUnitState, CoverageMembership } from '@server/application/testReporting/coverage/issueCoverage.js'

const hoisted = vi.hoisted(() => ({
  getCoverageUnitStates: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  getCoverageMembership: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  calls: [] as string[],
  createTotal: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  insertUnits: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  createRecord: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  findRecords: vi.fn<(...args: unknown[]) => unknown>(),
  findUnits: vi.fn<(...args: unknown[]) => unknown>(),
}))

vi.mock('@server/application/testReporting/coverage/issueCoverage.js', async () => {
  const actual = await vi.importActual<typeof import('@server/application/testReporting/coverage/issueCoverage.js')>(
    '@server/application/testReporting/coverage/issueCoverage.js',
  )
  return {
    issueCoverageFromUnitStates: actual.issueCoverageFromUnitStates,
    getCoverageUnitStates: (...args: unknown[]) => hoisted.getCoverageUnitStates(...args),
    getCoverageMembership: (...args: unknown[]) => hoisted.getCoverageMembership(...args),
  }
})

vi.mock('@server/db/biModels/IssueCoverageSnapshot.js', () => ({
  getIssueCoverageSnapshotModel: () => ({
    create: (...args: unknown[]) => { hoisted.calls.push('total'); return hoisted.createTotal(...args) },
  }),
}))
vi.mock('@server/db/biModels/CoverageUnitSnapshot.js', () => ({
  getCoverageUnitSnapshotModel: () => ({
    insertMany: (...args: unknown[]) => { hoisted.calls.push('units'); return hoisted.insertUnits(...args) },
    find: (...args: unknown[]) => hoisted.findUnits(...args),
  }),
}))
vi.mock('@server/db/biModels/CoverageCaptureRecord.js', () => ({
  getCoverageCaptureRecordModel: () => ({
    create: (...args: unknown[]) => { hoisted.calls.push('record'); return hoisted.createRecord(...args) },
    find: (...args: unknown[]) => hoisted.findRecords(...args),
  }),
}))

import {
  writeIssueCoverageSnapshot,
  getRecountedIssueCoverageTrend,
} from '@server/application/testReporting/coverage/issueCoverageSnapshot.js'

const figures = { ideaCount: 1, scriptedCount: 1, hasFailingTest: false }

function part(unitId: string, state: CoverageUnitState['state'], documentId = 'spec'): CoverageUnitState {
  return { unitKind: 'part', unitId, documentId, documentFilename: `${documentId}.docx`, partTitle: unitId, ...figures, state }
}
function issueUnit(unitId: string, state: CoverageUnitState['state'], issueTypeId = 'story'): CoverageUnitState {
  return {
    unitKind: 'issue', unitId, connectionId: 'conn-1', issueTypeId, issueLabelIds: [], provider: 'jira',
    displayKey: unitId, summary: unitId, ...figures, state,
  }
}

/** Requirements: parts of `spec`, and `story` issues. Defects: `bug` issues. */
const membership: CoverageMembership = (u, d) =>
  u.unitKind === 'part'
    ? d === 'requirement' && u.documentId === 'spec'
    : u.connectionId === 'conn-1' && u.issueTypeId === (d === 'requirement' ? 'story' : 'bug')

beforeEach(() => {
  for (const fn of [
    hoisted.getCoverageUnitStates, hoisted.getCoverageMembership, hoisted.createTotal,
    hoisted.insertUnits, hoisted.createRecord, hoisted.findRecords, hoisted.findUnits,
  ]) fn.mockReset()
  hoisted.calls.length = 0
  hoisted.createTotal.mockResolvedValue(undefined)
  hoisted.insertUnits.mockResolvedValue(undefined)
  hoisted.createRecord.mockResolvedValue(undefined)
})

describe('writeIssueCoverageSnapshot', () => {
  const base = {
    runId: 'run-1',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    variantId: 'v-1',
    capturedAt: new Date('2026-06-15T12:00:00Z'),
  }

  it('reads the units ONCE and writes both totals, every unit, then the record', async () => {
    hoisted.getCoverageUnitStates.mockResolvedValue({
      units: [part('s1', 'covered'), part('g1', 'no-test', 'guide'), issueUnit('OTS-1', 'failing'), issueUnit('OTS-9', 'covered', 'epic')],
      membership,
    })

    await writeIssueCoverageSnapshot(base)

    expect(hoisted.getCoverageUnitStates).toHaveBeenCalledTimes(1)
    expect(hoisted.getCoverageUnitStates).toHaveBeenCalledWith({ workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'v-1' })
    expect(hoisted.calls).toEqual(['total', 'total', 'units', 'record'])

    const totals = hoisted.createTotal.mock.calls.map(c => c[0] as Record<string, unknown>)
    expect(totals[0]).toMatchObject({
      dimension: 'requirement', total: 2, coveredCount: 1, failingCount: 1, noTestCount: 0, coveredPct: 50, schemaVersion: 2,
    })
    expect(totals[1]).toMatchObject({ dimension: 'defect', total: 0 })

    // Every unit is saved, whatever today's settings say about it.
    const rows = hoisted.insertUnits.mock.calls[0]![0] as Array<Record<string, unknown>>
    expect(rows.map(r => r.unitId)).toEqual(['s1', 'g1', 'OTS-1', 'OTS-9'])
    expect(rows[1]).toMatchObject({ unitKind: 'part', documentId: 'guide', state: 'no-test', runId: 'run-1', capturedAt: base.capturedAt })
    expect(rows[3]).toMatchObject({ unitKind: 'issue', connectionId: 'conn-1', issueTypeId: 'epic', state: 'covered' })
    expect(hoisted.insertUnits.mock.calls[0]![1]).toEqual({ ordered: true })
    expect(hoisted.createRecord.mock.calls[0]![0]).toMatchObject({
      runId: 'run-1', workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'v-1', unitCount: 4,
    })
  })

  it('writes a record of zero for a run with no units', async () => {
    hoisted.getCoverageUnitStates.mockResolvedValue({ units: [], membership })
    await writeIssueCoverageSnapshot(base)
    expect(hoisted.insertUnits).not.toHaveBeenCalled()
    expect(hoisted.createRecord.mock.calls[0]![0]).toMatchObject({ unitCount: 0 })
  })

  it('writes no record when the unit rows fail, and does not throw', async () => {
    hoisted.getCoverageUnitStates.mockResolvedValue({ units: [part('s1', 'covered')], membership })
    hoisted.insertUnits.mockRejectedValue(new Error('duplicate key'))
    const log = vi.fn()
    await expect(writeIssueCoverageSnapshot({ ...base, log })).resolves.toBeUndefined()
    expect(hoisted.createRecord).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith('warn', expect.stringMatching(/Failed to save coverage units/))
  })

  it('still saves the units when a total write fails', async () => {
    hoisted.getCoverageUnitStates.mockResolvedValue({ units: [part('s1', 'covered')], membership })
    hoisted.createTotal.mockRejectedValue(new Error('BI mongo down'))
    const log = vi.fn()
    await writeIssueCoverageSnapshot({ ...base, log })
    expect(log).toHaveBeenCalledWith('warn', expect.stringMatching(/Failed to write requirement coverage snapshot/))
    expect(log).toHaveBeenCalledWith('warn', expect.stringMatching(/Failed to write defect coverage snapshot/))
    expect(hoisted.createRecord).toHaveBeenCalledTimes(1)
  })

  it('swallows a failed read (nothing written, logged once)', async () => {
    hoisted.getCoverageUnitStates.mockRejectedValue(new Error('OLTP read failed'))
    const log = vi.fn()
    await expect(writeIssueCoverageSnapshot({ ...base, log })).resolves.toBeUndefined()
    expect(hoisted.calls).toEqual([])
    expect(log).toHaveBeenCalledWith('warn', expect.stringMatching(/Failed to compute coverage snapshots/))
  })
})

describe('getRecountedIssueCoverageTrend', () => {
  function chain(rows: unknown[]) {
    const c = {
      sort: vi.fn(() => c),
      select: vi.fn(() => c),
      lean: vi.fn(() => c),
      exec: vi.fn(() => Promise.resolve(rows)),
    }
    return c
  }
  const at = (h: number) => new Date(Date.UTC(2026, 9, 1, h))
  const record = (runId: string, h: number, unitCount: number) =>
    ({ runId, capturedAt: at(h), unitCount, applicationId: 'app-1' })
  const row = (runId: string, unitKind: 'part' | 'issue', unitId: string, state: string, extra: Record<string, string> = {}) =>
    ({ runId, unitKind, unitId, state, ...extra })

  it('reads records by workspace, variant and window, oldest first, and recounts with today’s rule', async () => {
    const records = chain([record('r1', 1, 3), record('r2', 2, 3)])
    hoisted.findRecords.mockReturnValue(records)
    const units = chain([
      row('r1', 'part', 's1', 'covered', { documentId: 'spec' }),
      row('r1', 'issue', 'OTS-1', 'no-test', { connectionId: 'conn-1', issueTypeId: 'story' }),
      row('r1', 'issue', 'OTS-2', 'covered', { connectionId: 'conn-1', issueTypeId: 'bug' }),
      row('r2', 'part', 's1', 'covered', { documentId: 'spec' }),
      row('r2', 'issue', 'OTS-1', 'covered', { connectionId: 'conn-1', issueTypeId: 'story' }),
      row('r2', 'issue', 'OTS-2', 'covered', { connectionId: 'conn-1', issueTypeId: 'bug' }),
    ])
    hoisted.findUnits.mockReturnValue(units)
    hoisted.getCoverageMembership.mockResolvedValue(membership)

    const points = await getRecountedIssueCoverageTrend('ws-1', 'v-1', 'requirement', 1_000)

    expect(hoisted.findRecords).toHaveBeenCalledWith({ workspaceId: 'ws-1', variantId: 'v-1', capturedAt: { $gte: new Date(1_000) } })
    expect(records.sort).toHaveBeenCalledWith({ capturedAt: 1 })
    expect(hoisted.findUnits).toHaveBeenCalledWith({ workspaceId: 'ws-1', runId: { $in: ['r1', 'r2'] } })
    expect(hoisted.getCoverageMembership).toHaveBeenCalledWith('ws-1', 'app-1')
    expect(points).toEqual([
      { runId: 'r1', capturedAt: at(1).toISOString(), dimension: 'requirement', total: 2, coveredCount: 1, coveredPct: 50 },
      { runId: 'r2', capturedAt: at(2).toISOString(), dimension: 'requirement', total: 2, coveredCount: 2, coveredPct: 100 },
    ])
  })

  it('skips a run whose rows do not match its record, draws a zero-unit run, and reads nothing without records', async () => {
    hoisted.findRecords.mockReturnValue(chain([record('short', 1, 2), record('empty', 2, 0)]))
    hoisted.findUnits.mockReturnValue(chain([row('short', 'part', 's1', 'covered', { documentId: 'spec' })]))
    hoisted.getCoverageMembership.mockResolvedValue(membership)
    const points = await getRecountedIssueCoverageTrend('ws-1', 'v-1', 'requirement', 0)
    expect(points).toEqual([
      expect.objectContaining({ runId: 'empty', total: 0, coveredCount: 0, coveredPct: 0 }),
    ])

    hoisted.findRecords.mockReturnValue(chain([]))
    hoisted.findUnits.mockClear()
    expect(await getRecountedIssueCoverageTrend('ws-1', 'v-1', 'defect', 0)).toEqual([])
    expect(hoisted.findUnits).not.toHaveBeenCalled()
  })
})
