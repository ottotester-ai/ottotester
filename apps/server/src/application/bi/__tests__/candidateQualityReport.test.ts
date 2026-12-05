/**
 * Unit tests for the CQI report builder.
 *
 * The load-bearing new logic is the two-pass grouping: the proposer pass
 * and the refiner pass of the SAME candidate collapse into one report row
 * with a `proposer` block and a `refiner` block, keyed by (proposalId,
 * candidateOrdinal). A candidate the refiner dropped has a proposer block
 * but no refiner block, keeps its proposer score, and — because its
 * headline (after-refiner) model is null — is excluded by any Model filter.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { vi } from 'vitest'

vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  findManyByIds: vi.fn(async () => [{ _id: 'ws-1', name: 'Web App', orgId: 'org-1' }]),
}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findManyByIds: vi.fn(async () => [{ _id: 'app-1', name: 'Storefront' }]),
}))
vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findManyByIds: vi.fn(async () => [{ _id: 'var-1', name: 'Production', baseUrl: 'https://x' }]),
}))
vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  getOrgsByIdsIncludingDeleted: vi.fn(async () => [{ _id: 'org-1', name: 'Acme Corp' }]),
}))

import {
  __setMetricsRepositoryForTests,
  __resetMetricsRepositoryForTests,
  type MetricsRepository,
} from '@server/infrastructure/bi/mongoMetricsRepository.js'
import { getCandidateQualityReport } from '../qualityReports.js'

function scoreDoc(over: Record<string, unknown>) {
  return {
    _id: Math.random().toString(36).slice(2),
    proposalId: 'prop-1',
    candidateOrdinal: 0,
    pass: 'proposer',
    candidateTestId: 'cand-a',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    variantId: 'var-1',
    candidateName: 'Sign in with valid credentials',
    intent: 'happy-path',
    producedByModel: 'openrouter:proposer-model',
    evidence: { requestSummary: 'rs', fidelityEvidence: 'fe', testabilityEvidence: 'te' },
    requirementsFidelity: 3,
    testability: 4,
    cqi: 90,
    schemaVersion: 1,
    createdAt: new Date('2026-08-14T00:00:00Z'),
    ...over,
  }
}

/** Mimic the real `findCandidateScores` query for the fields the report's
 * two-stage Model filter uses (pass / producedByModel / proposalIds), so the
 * cap-safe two-stage path is exercised rather than short-circuited. */
function makeRepo(scores: Array<Record<string, unknown>>): MetricsRepository {
  return {
    findCandidateScores: vi.fn(async (filter: Record<string, unknown>) => {
      let out = scores
      if (filter.pass) out = out.filter(s => s.pass === filter.pass)
      if (filter.producedByModel) out = out.filter(s => s.producedByModel === filter.producedByModel)
      if (filter.proposalIds) {
        const ids = filter.proposalIds as string[]
        out = out.filter(s => ids.includes(s.proposalId as string))
      }
      return out
    }),
  } as unknown as MetricsRepository
}

beforeEach(() => __resetMetricsRepositoryForTests())

describe('getCandidateQualityReport', () => {
  it('pairs the proposer and refiner passes of one candidate into a single row', async () => {
    __setMetricsRepositoryForTests(
      makeRepo([
        scoreDoc({ pass: 'proposer', requirementsFidelity: 2, testability: 3, cqi: 60 }),
        scoreDoc({
          pass: 'refiner',
          requirementsFidelity: 3,
          testability: 4,
          cqi: 90,
          producedByModel: 'openrouter:refiner-model',
        }),
      ]),
    )
    const report = await getCandidateQualityReport({})
    expect(report.rows).toHaveLength(1)
    const row = report.rows[0]!
    expect(row.proposer).toMatchObject({ cqi: 60, requirementsFidelity: 2, testability: 3 })
    expect(row.refiner).toMatchObject({ cqi: 90, requirementsFidelity: 3, testability: 4 })
    // Headline facet = after-refiner pass.
    expect(row.model).toBe('openrouter:refiner-model')
    expect(row.band).toBe('excellent') // 90
    expect(row.scope.applicationName).toBe('Storefront')
  })

  it('keeps an unsaved candidate with its proposer score and a null refiner block', async () => {
    __setMetricsRepositoryForTests(
      makeRepo([scoreDoc({ pass: 'proposer', cqi: 55, candidateTestId: null })]),
    )
    const report = await getCandidateQualityReport({})
    expect(report.rows).toHaveLength(1)
    const row = report.rows[0]!
    expect(row.proposer?.cqi).toBe(55)
    expect(row.refiner).toBeNull()
    // No after-refiner pass → headline model is null, band falls back to
    // the proposer band (55 → fair).
    expect(row.model).toBeNull()
    expect(row.band).toBe('fair')
  })

  it('excludes an unsaved candidate when a Model filter is set (keyed on the after-refiner pass)', async () => {
    __setMetricsRepositoryForTests(
      makeRepo([
        // survivor: both passes, refiner produced by the selected model
        scoreDoc({ proposalId: 'p', candidateOrdinal: 0, pass: 'proposer' }),
        scoreDoc({
          proposalId: 'p',
          candidateOrdinal: 0,
          pass: 'refiner',
          producedByModel: 'openrouter:refiner-model',
        }),
        // dropped: proposer only, no refiner pass
        scoreDoc({ proposalId: 'p', candidateOrdinal: 1, pass: 'proposer', candidateTestId: null }),
      ]),
    )
    const report = await getCandidateQualityReport({ modelSpec: 'openrouter:refiner-model' })
    expect(report.rows).toHaveLength(1)
    expect(report.rows[0]!.candidateOrdinal).toBe(0)
  })
})

describe('getCandidateQualityReport — passes whose scores could not be read', () => {
  const notGraded = (over: Record<string, unknown>) => {
    const doc = scoreDoc({ notGraded: true, ...over })
    delete (doc as Record<string, unknown>).requirementsFidelity
    delete (doc as Record<string, unknown>).testability
    delete (doc as Record<string, unknown>).cqi
    return doc
  }

  it('shows a not-graded after-refiner pass with its evidence, null scores, and no headline band', async () => {
    __setMetricsRepositoryForTests(
      makeRepo([
        scoreDoc({ pass: 'proposer', requirementsFidelity: 3, testability: 3, cqi: 75 }),
        notGraded({ pass: 'refiner', producedByModel: 'openrouter:refiner-model' }),
      ]),
    )
    const row = (await getCandidateQualityReport({})).rows[0]!
    expect(row.proposer).toMatchObject({ notGraded: false, cqi: 75, band: 'good' })
    expect(row.refiner).toMatchObject({
      notGraded: true,
      cqi: null,
      band: null,
      requirementsFidelity: null,
      testability: null,
      evidence: { requestSummary: 'rs', fidelityEvidence: 'fe', testabilityEvidence: 'te' },
    })
    // No fall back to the proposer's "good": an earlier grade must not stand
    // for the unreadable later one.
    expect(row.band).toBeNull()
    expect(row.model).toBe('openrouter:refiner-model')
  })

  it('leaves the headline unbanded when both passes are not graded', async () => {
    __setMetricsRepositoryForTests(makeRepo([notGraded({ pass: 'proposer' }), notGraded({ pass: 'refiner' })]))
    const row = (await getCandidateQualityReport({})).rows[0]!
    expect(row.proposer?.notGraded).toBe(true)
    expect(row.refiner?.notGraded).toBe(true)
    expect(row.band).toBeNull()
  })

  it('still falls back to the proposer band for an unsaved candidate', async () => {
    __setMetricsRepositoryForTests(makeRepo([scoreDoc({ pass: 'proposer', cqi: 55, candidateTestId: null })]))
    const row = (await getCandidateQualityReport({})).rows[0]!
    expect(row.refiner).toBeNull()
    expect(row.band).toBe('fair')
  })

  it('reads a row saved before the mark existed as graded, 0 included', async () => {
    __setMetricsRepositoryForTests(
      makeRepo([scoreDoc({ pass: 'refiner', requirementsFidelity: 0, testability: 0, cqi: 0 })]),
    )
    const row = (await getCandidateQualityReport({})).rows[0]!
    expect(row.refiner).toMatchObject({ notGraded: false, cqi: 0, band: 'poor' })
  })
})

describe('getCandidateQualityReport — whether each test was saved', () => {
  it('marks a test with an id as saved, with no reason', async () => {
    __setMetricsRepositoryForTests(
      makeRepo([scoreDoc({ pass: 'proposer' }), scoreDoc({ pass: 'refiner' })]),
    )
    const row = (await getCandidateQualityReport({})).rows[0]!
    expect(row.saved).toBe(true)
    expect(row.notSaved).toBeNull()
  })

  it('names the step and the refiner reason for a test that was not saved', async () => {
    __setMetricsRepositoryForTests(
      makeRepo([
        scoreDoc({ pass: 'proposer', candidateTestId: null, notSavedBy: 'refiner', notSavedReason: 'needs the file system' }),
      ]),
    )
    const row = (await getCandidateQualityReport({})).rows[0]!
    expect(row.saved).toBe(false)
    expect(row.notSaved).toEqual({ by: 'refiner', reason: 'needs the file system' })
  })

  it('reports no step for a row graded before the reason was recorded', async () => {
    __setMetricsRepositoryForTests(makeRepo([scoreDoc({ pass: 'proposer', candidateTestId: null })]))
    const row = (await getCandidateQualityReport({})).rows[0]!
    expect(row.saved).toBe(false)
    expect(row.notSaved).toEqual({ by: null, reason: null })
  })
})

describe('getCandidateQualityReport — a test graded once for both passes', () => {
  const noRefiner = (over: Record<string, unknown> = {}) => {
    const d = scoreDoc({ pass: 'refiner', sameGrade: true, ...over }) as Record<string, unknown>
    delete d.producedByModel
    return d
  }

  it('says so on the after-refiner pass only, with no model when no refiner read it', async () => {
    __setMetricsRepositoryForTests(makeRepo([
      scoreDoc({}), scoreDoc({ pass: 'refiner', sameGrade: true, producedByModel: 'openrouter:refiner-model' }),
      scoreDoc({ candidateOrdinal: 1 }), noRefiner({ candidateOrdinal: 1 }),
      scoreDoc({ candidateOrdinal: 2 }), scoreDoc({ candidateOrdinal: 2, pass: 'refiner' }),
    ]))
    const rows = (await getCandidateQualityReport({})).rows.sort((a, b) => a.candidateOrdinal - b.candidateOrdinal)
    expect(rows.map(r => [r.proposer!.sameGrade, r.refiner!.sameGrade, r.refiner!.producedByModel, r.model])).toEqual([
      [false, true, 'openrouter:refiner-model', 'openrouter:refiner-model'],
      [false, true, null, null],
      [false, false, 'openrouter:proposer-model', 'openrouter:proposer-model'],
    ])
  })

  it('leaves a test no refiner read out of every model filter', async () => {
    __setMetricsRepositoryForTests(makeRepo([scoreDoc({}), noRefiner()]))
    for (const modelSpec of ['openrouter:proposer-model', 'openrouter:refiner-model']) {
      expect((await getCandidateQualityReport({ modelSpec })).rows).toEqual([])
    }
  })
})

describe('getCandidateQualityReport — a test whose source was too long', () => {
  it('says so once, whichever pass says it, and not on any other', async () => {
    __setMetricsRepositoryForTests(makeRepo([
      scoreDoc({ sourceTooLong: true }), scoreDoc({ pass: 'refiner', sourceTooLong: true }),
      scoreDoc({ candidateOrdinal: 1, sourceTooLong: true }),
      scoreDoc({ candidateOrdinal: 2, pass: 'refiner', sourceTooLong: true }),
      scoreDoc({ candidateOrdinal: 3 }), scoreDoc({ candidateOrdinal: 3, pass: 'refiner' }),
    ]))
    const rows = (await getCandidateQualityReport({})).rows.sort((a, b) => a.candidateOrdinal - b.candidateOrdinal)
    expect(rows.map(r => r.sourceTooLong)).toEqual([true, true, true, false])
  })
})
