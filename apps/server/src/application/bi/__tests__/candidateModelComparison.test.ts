/**
 * CQI Model Leaderboard aggregation.
 *
 * `getModelComparisonCharts(filter, 'candidate')` groups CandidateScore rows
 * by (model, pass) into the proposer/refiner scatter. The load-bearing bits:
 * mean CQI per group, cost PER CANDIDATE (the per-proposal cost repeats on
 * every candidate row, so it must be deduped by proposal before dividing by
 * the candidate count), an unpriced group (null cost) dropping to a null cost
 * figure, and the `pass` discriminator that colors the two series.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { vi } from 'vitest'

import {
  __setMetricsRepositoryForTests,
  __resetMetricsRepositoryForTests,
  type MetricsRepository,
} from '@server/infrastructure/bi/mongoMetricsRepository.js'
import { getModelComparisonCharts, getCandidateQualityCharts } from '../dashboardService.js'

function doc(over: Record<string, unknown>) {
  return {
    _id: Math.random().toString(36).slice(2),
    proposalId: 'prop-1',
    candidateOrdinal: 0,
    pass: 'proposer',
    workspaceId: 'ws-1',
    candidateName: 'x',
    intent: 'happy-path',
    producedByModel: 'openrouter:proposer-model',
    evidence: { requestSummary: '', fidelityEvidence: '', testabilityEvidence: '' },
    requirementsFidelity: 3,
    testability: 4,
    cqi: 90,
    schemaVersion: 1,
    createdAt: new Date('2026-08-14T00:00:00Z'),
    ...over,
  }
}

function makeRepo(scores: Array<Record<string, unknown>>): MetricsRepository {
  return {
    findCandidateScores: vi.fn(async (filter: Record<string, unknown>) => {
      let out = scores
      if (filter.producedByModel) out = out.filter(s => s.producedByModel === filter.producedByModel)
      return out
    }),
  } as unknown as MetricsRepository
}

beforeEach(() => __resetMetricsRepositoryForTests())

describe('getModelComparisonCharts — candidate', () => {
  it('splits into per-(model, pass) rows and divides the proposal cost by candidate count', async () => {
    // One proposal, 2 candidates, proposer cost 10¢ (repeated on both rows),
    // refiner cost 6¢. Cost per candidate = 10/2 = 5 (proposer), 6/2 = 3 (refiner).
    __setMetricsRepositoryForTests(
      makeRepo([
        doc({ candidateOrdinal: 0, pass: 'proposer', cqi: 80, proposalPassCostCents: 10 }),
        doc({ candidateOrdinal: 1, pass: 'proposer', cqi: 100, proposalPassCostCents: 10 }),
        doc({ candidateOrdinal: 0, pass: 'refiner', cqi: 90, proposalPassCostCents: 6, producedByModel: 'openrouter:refiner-model' }),
        doc({ candidateOrdinal: 1, pass: 'refiner', cqi: 90, proposalPassCostCents: 6, producedByModel: 'openrouter:refiner-model' }),
      ]),
    )
    const payload = await getModelComparisonCharts({}, 'candidate')
    expect(payload.agent).toBe('candidate')
    const proposer = payload.leaderboard.find(r => r.pass === 'proposer')!
    const refiner = payload.leaderboard.find(r => r.pass === 'refiner')!
    expect(proposer.model).toBe('openrouter:proposer-model')
    expect(proposer.meanQuality).toBe(90) // (80 + 100) / 2
    expect(proposer.costCentsPerTest).toBe(5) // 10¢ deduped / 2 candidates
    expect(refiner.costCentsPerTest).toBe(3) // 6¢ / 2 candidates
    expect(proposer.runCount).toBe(1) // one proposal
    expect(proposer.scoreCount).toBe(2) // two candidates
  })

  it('leaves cost null for an unpriced model, and quality-per-dollar null', async () => {
    __setMetricsRepositoryForTests(
      makeRepo([
        doc({ pass: 'proposer', proposalPassCostCents: null }),
        doc({ candidateOrdinal: 1, pass: 'proposer', proposalPassCostCents: null }),
      ]),
    )
    const payload = await getModelComparisonCharts({}, 'candidate')
    const row = payload.leaderboard[0]!
    expect(row.costCentsPerTest).toBeNull()
    expect(row.qualityPerDollar).toBeNull()
  })

  it('cost trend counts BOTH passes when proposer and refiner share a model', async () => {
    // Same proposal + same model for both passes: proposer cost 10, refiner 6.
    // The day's per-candidate cost = (10 + 6) / 2 candidates = 8 — deduping by
    // proposalId alone would drop the refiner's 6 and report 10 / 2 = 5.
    __setMetricsRepositoryForTests(
      makeRepo([
        doc({ proposalId: 'P', candidateOrdinal: 0, pass: 'proposer', producedByModel: 'openrouter:shared', proposalPassCostCents: 10 }),
        doc({ proposalId: 'P', candidateOrdinal: 0, pass: 'refiner', producedByModel: 'openrouter:shared', proposalPassCostCents: 6 }),
      ]),
    )
    const payload = await getModelComparisonCharts({}, 'candidate')
    const trend = payload.costTrends.find(t => t.model === 'openrouter:shared')!
    expect(trend.points[0]!.value).toBe(8)
  })

  it('carries the two CQI dimensions and a distribution per model', async () => {
    __setMetricsRepositoryForTests(
      makeRepo([doc({ proposalPassCostCents: 4 }), doc({ candidateOrdinal: 1, cqi: 70, proposalPassCostCents: 4 })]),
    )
    const payload = await getModelComparisonCharts({}, 'candidate')
    expect(payload.dimensions).toEqual(['cqi', 'requirementsFidelity', 'testability'])
    const cqiDist = payload.distributions.find(d => d.dimension === 'cqi')!
    expect(cqiDist.model).toBe('openrouter:proposer-model')
    expect(cqiDist.count).toBe(2)
  })
})

describe('getModelComparisonCharts — candidate passes whose scores could not be read', () => {
  const notGraded = (over: Record<string, unknown>) => {
    const d = doc({ notGraded: true, ...over }) as Record<string, unknown>
    delete d.requirementsFidelity
    delete d.testability
    delete d.cqi
    return d
  }

  it('leaves a not-graded pass out of quality but keeps it in the cost per candidate', async () => {
    // Two candidates, one not graded. Proposal cost 10¢ over both candidates
    // = 5¢ each; mean quality is the one real grade, 80.
    __setMetricsRepositoryForTests(
      makeRepo([
        doc({ candidateOrdinal: 0, cqi: 80, proposalPassCostCents: 10, proposalPassTokens: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }),
        notGraded({ candidateOrdinal: 1, proposalPassCostCents: 10, proposalPassTokens: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }),
      ]),
    )
    const payload = await getModelComparisonCharts({}, 'candidate')
    const row = payload.leaderboard[0]!
    expect(row.meanQuality).toBe(80)
    expect(row.scoreCount).toBe(1)
    expect(row.costCentsPerTest).toBe(5)
    expect(row.tokensPerRun).toBe(1)
    expect(payload.distributions.find(d => d.dimension === 'cqi')!.count).toBe(1)
    expect(payload.qualityTrends[0]!.points[0]!.value).toBe(80)
    expect(payload.costTrends[0]!.points[0]!.value).toBe(5)
  })

  it('leaves a model with no real grade off the leaderboard', async () => {
    __setMetricsRepositoryForTests(makeRepo([notGraded({ proposalPassCostCents: 4 })]))
    const payload = await getModelComparisonCharts({}, 'candidate')
    expect(payload.leaderboard).toEqual([])
    expect(payload.distributions).toEqual([])
  })
})

describe('getCandidateQualityCharts — passes whose scores could not be read', () => {
  it('leaves not-graded passes out of the trend, the dimension means and the distribution', async () => {
    const ng = doc({ pass: 'refiner', notGraded: true, createdAt: new Date() }) as Record<string, unknown>
    delete ng.requirementsFidelity
    delete ng.testability
    delete ng.cqi
    __setMetricsRepositoryForTests(
      makeRepo([doc({ pass: 'refiner', requirementsFidelity: 4, testability: 4, cqi: 100, createdAt: new Date() }), ng]),
    )
    const charts = await getCandidateQualityCharts({})
    expect(charts.totalCandidates).toBe(1)
    expect(charts.cqiTrend.map(p => p.cqi)).toEqual([100])
    expect(charts.dimensionMean).toEqual({ requirementsFidelity: 4, testability: 4 })
    expect(charts.distribution.reduce((n, b) => n + b.count, 0)).toBe(1)
    expect(charts.distribution[9]!.count).toBe(1)
  })
})

describe('getModelComparisonCharts — a test graded once for both passes', () => {
  const M = 'openrouter:shared'
  const shared = (over: Record<string, unknown> = {}) => doc({ pass: 'refiner', sameGrade: true, producedByModel: M, ...over })
  const of = async (rows: Array<Record<string, unknown>>) => {
    __setMetricsRepositoryForTests(makeRepo(rows))
    return getModelComparisonCharts({}, 'candidate')
  }

  it('counts it once in the box plot and the trend of a model that made both passes', async () => {
    const payload = await of([
      doc({ cqi: 100, producedByModel: M }), shared({ cqi: 100 }),
      doc({ candidateOrdinal: 1, cqi: 40, producedByModel: M }), doc({ candidateOrdinal: 1, pass: 'refiner', cqi: 70, producedByModel: M }),
      // The same place in another proposal is another test.
      doc({ proposalId: 'prop-2', cqi: 50, producedByModel: M }), shared({ proposalId: 'prop-2', cqi: 50 }),
    ])
    expect(payload.distributions.map(d => d.count)).toEqual([4, 4, 4])
    // (100 + 40 + 70 + 50) / 4
    expect(payload.qualityTrends).toEqual([{ model: M, points: [{ date: '2026-08-14', value: 65 }] }])
    // The leaderboard is per pass, so each pass keeps its own.
    expect(payload.leaderboard.map(r => [r.pass, r.scoreCount]).sort()).toEqual([['proposer', 3], ['refiner', 3]])
  })

  it('counts it for each model when the two passes have their own', async () => {
    const payload = await of([doc({ cqi: 100 }), shared({ cqi: 100 })])
    expect(payload.distributions.filter(d => d.dimension === 'cqi').map(d => [d.model, d.count])).toEqual([
      ['openrouter:proposer-model', 1], [M, 1],
    ])
    expect(payload.qualityTrends).toHaveLength(2)
  })

  it('keeps it once when only the second pass is in the window', async () => {
    expect((await of([shared({ cqi: 100 })])).distributions.map(d => d.count)).toEqual([1, 1, 1])
    // Another test's grade, or another proposal's, isn't this one's.
    for (const other of [{ candidateOrdinal: 1 }, { proposalId: 'prop-2' }]) {
      expect((await of([doc({ producedByModel: M }), shared(other)])).distributions.map(d => d.count)).toEqual([2, 2, 2])
    }
  })

  it('keeps every test in the second pass, so its cost is still per test', async () => {
    const cost = { proposalPassCostCents: 6 }
    const payload = await of([shared(cost), doc({ candidateOrdinal: 1, pass: 'refiner', producedByModel: M, ...cost }), shared({ candidateOrdinal: 2, ...cost })])
    expect(payload.leaderboard.map(r => [r.pass, r.scoreCount, r.costCentsPerTest])).toEqual([['refiner', 3, 2]])
  })

  it('credits no model with a second pass no refiner made, and does not call it one whose model is missing', async () => {
    const noModel = (over: Record<string, unknown>) => {
      const d = shared(over) as Record<string, unknown>
      delete d.producedByModel
      return d
    }
    const changed = noModel({ candidateOrdinal: 1 })
    delete changed.sameGrade
    const payload = await of([doc({}), noModel({}), doc({ candidateOrdinal: 1 }), changed])
    expect(payload.leaderboard.map(r => [r.model, r.pass])).toEqual([['openrouter:proposer-model', 'proposer']])
    expect(payload.distributions.map(d => [d.model, d.count])).toEqual(Array(3).fill(['openrouter:proposer-model', 2]))
    expect(payload.qualityTrends.map(t => t.model)).toEqual(['openrouter:proposer-model'])
    expect(payload.unattributedScoreCount).toBe(0)
    const missing = doc({}) as Record<string, unknown>
    delete missing.producedByModel
    expect((await of([missing])).unattributedScoreCount).toBe(1)
  })
})

describe('getCandidateQualityCharts — a test graded once for both passes', () => {
  it('counts it once, since only the second pass is read', async () => {
    const now = new Date()
    __setMetricsRepositoryForTests({
      findCandidateScores: vi.fn(async (f: Record<string, unknown>) =>
        [doc({ cqi: 80, createdAt: now }), doc({ pass: 'refiner', sameGrade: true, cqi: 80, createdAt: now })].filter(s => !f.pass || s.pass === f.pass)),
    } as unknown as MetricsRepository)
    const charts = await getCandidateQualityCharts({})
    expect(charts.totalCandidates).toBe(1)
    expect(charts.cqiTrend.map(p => p.cqi)).toEqual([80])
  })
})
