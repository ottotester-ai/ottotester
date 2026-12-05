/**
 * Tests for the candidate-coverage snapshot writer + trend reader.
 *
 * The BI model and the live coverage compute are mocked at module
 * load. The load-bearing guarantees pinned here:
 *   - the writer is BEST-EFFORT — a failure in the compute OR the BI
 *     write is swallowed (logged), never thrown, so a snapshot failure
 *     can never fail the run pipeline;
 *   - the writer persists the live coverage figures verbatim;
 *   - the reader filters by window + workspace and maps rows oldest-first.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoisted = vi.hoisted(() => ({
  getCandidateCoverage: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  create: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  find: vi.fn<(...args: unknown[]) => unknown>(),
}))

vi.mock('@server/application/testReporting/coverage/candidateCoverage.js', () => ({
  getCandidateCoverage: (...args: unknown[]) => hoisted.getCandidateCoverage(...args),
}))

vi.mock('@server/db/biModels/CandidateCoverageSnapshot.js', () => ({
  getCandidateCoverageSnapshotModel: () => ({
    create: (...args: unknown[]) => hoisted.create(...args),
    find: (...args: unknown[]) => hoisted.find(...args),
  }),
}))

import {
  writeCandidateCoverageSnapshot,
  getCoverageTrend,
} from '@server/application/testReporting/coverage/candidateCoverageSnapshot.js'

function coverage(over: Record<string, number> = {}) {
  return {
    applicationId: 'app-1',
    variantId: 'v-1',
    totalActiveCandidates: over.totalActiveCandidates ?? 40,
    authoredCount: over.authoredCount ?? 28,
    passingCount: over.passingCount ?? 21,
    authoredPct: over.authoredPct ?? 70,
    passingPct: over.passingPct ?? 53,
    byCandidate: [],
  }
}

beforeEach(() => {
  hoisted.getCandidateCoverage.mockReset()
  hoisted.create.mockReset()
  hoisted.find.mockReset()
})

describe('writeCandidateCoverageSnapshot', () => {
  const base = {
    runId: 'run-1',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    variantId: 'v-1',
    capturedAt: new Date('2026-06-15T12:00:00Z'),
  }

  it('persists the live coverage figures for the run', async () => {
    hoisted.getCandidateCoverage.mockResolvedValue(coverage({ authoredCount: 30, passingCount: 25, authoredPct: 75, passingPct: 63 }))
    hoisted.create.mockResolvedValue(undefined)

    await writeCandidateCoverageSnapshot(base)

    expect(hoisted.getCandidateCoverage).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'v-1',
    })
    const doc = hoisted.create.mock.calls[0][0] as Record<string, unknown>
    expect(doc).toMatchObject({
      runId: 'run-1',
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'v-1',
      capturedAt: base.capturedAt,
      totalActiveCandidates: 40,
      authoredCount: 30,
      passingCount: 25,
      authoredPct: 75,
      passingPct: 63,
      schemaVersion: 2,
    })
    expect(typeof doc._id).toBe('string')
  })

  it('is best-effort — a BI write failure is swallowed (never thrown) and logged', async () => {
    hoisted.getCandidateCoverage.mockResolvedValue(coverage())
    hoisted.create.mockRejectedValue(new Error('BI mongo down'))
    const log = vi.fn()

    await expect(writeCandidateCoverageSnapshot({ ...base, log })).resolves.toBeUndefined()
    expect(log).toHaveBeenCalledWith('warn', expect.stringMatching(/Failed to write candidate coverage snapshot/))
  })

  it('swallows a coverage-compute failure too (no snapshot written)', async () => {
    hoisted.getCandidateCoverage.mockRejectedValue(new Error('OLTP read failed'))
    const log = vi.fn()

    await expect(writeCandidateCoverageSnapshot({ ...base, log })).resolves.toBeUndefined()
    expect(hoisted.create).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith('warn', expect.stringMatching(/Failed to write candidate coverage snapshot/))
  })
})

describe('getCoverageTrend', () => {
  function mockFindChain(rows: unknown[]) {
    const chain = {
      sort: vi.fn(() => chain),
      lean: vi.fn(() => chain),
      exec: vi.fn(() => Promise.resolve(rows)),
    }
    hoisted.find.mockReturnValue(chain)
    return chain
  }

  it('queries by workspace + variant + current version + capturedAt window, sorted oldest-first', async () => {
    const chain = mockFindChain([])
    await getCoverageTrend('ws-1', 'v-1', 1_700_000_000_000)

    // Only version 2 points: version 1 measured coverage differently, and
    // drawing both on one line would show a change of measure as a change
    // in coverage.
    expect(hoisted.find).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      variantId: 'v-1',
      schemaVersion: 2,
      capturedAt: { $gte: new Date(1_700_000_000_000) },
    })
    expect(chain.sort).toHaveBeenCalledWith({ capturedAt: 1 })
  })

  it('maps rows to trend points with ISO timestamps', async () => {
    const captured = new Date('2026-06-15T12:00:00Z')
    mockFindChain([
      {
        runId: 'run-1',
        capturedAt: captured,
        totalActiveCandidates: 40,
        authoredCount: 28,
        passingCount: 21,
        authoredPct: 70,
        passingPct: 53,
      },
    ])

    const points = await getCoverageTrend('ws-1', 'v-1', 0)
    expect(points).toEqual([
      {
        runId: 'run-1',
        capturedAt: captured.toISOString(),
        totalActiveCandidates: 40,
        authoredCount: 28,
        passingCount: 21,
        authoredPct: 70,
        passingPct: 53,
      },
    ])
  })
})
