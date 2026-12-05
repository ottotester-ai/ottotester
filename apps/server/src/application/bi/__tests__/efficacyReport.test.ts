/**
 * Unit tests for the hint-efficacy detail report —
 * `getHintEfficacyReport`: row mapping, the corpus rollup bucket
 * counts, and the truncation flag. The hint corpus reader and the
 * scope-name domain repos are mocked with a fixed universe.
 *
 * The pure efficacy classifiers (`classifyHint`, `efficacyPriorMean`,
 * `adoptionRate`) are exercised in
 * `domain/hints/__tests__/efficacy.test.ts`, beside the functions.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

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

const findForEfficacyReport = vi.fn()
vi.mock('@server/domain/hints/hintRepository.js', () => ({
  findForEfficacyReport: (...args: unknown[]) => findForEfficacyReport(...args),
}))

import { getHintEfficacyReport, EFFICACY_REPORT_ROW_CAP } from '../efficacyReport.js'
import { EFFICACY_RATED_MIN_ADOPTIONS } from '@server/domain/hints/efficacy.js'

/** Minimal hint document shape the report reads. */
function makeHint(over: Record<string, unknown> = {}) {
  return {
    _id: 'hint-1',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    variantId: 'var-1',
    category: 'selector',
    element: 'Login button',
    pattern: 'use getByRole',
    injectedCount: 0,
    adoptedCount: 0,
    effectiveCount: 0,
    failureCount: 0,
    active: true,
    createdAt: new Date('2026-05-01T00:00:00Z'),
    ...over,
  }
}

beforeEach(() => {
  findForEfficacyReport.mockReset()
  // Pin the prior so the cut point is a known 0.5 regardless of env.
  delete process.env.HINT_EFFICACY_PRIOR_ALPHA
  delete process.env.HINT_EFFICACY_PRIOR_BETA
})

describe('getHintEfficacyReport', () => {
  it('maps a hint row with the smoothed rate and resolved scope', async () => {
    findForEfficacyReport.mockResolvedValue([
      makeHint({ injectedCount: 50, adoptedCount: 20, effectiveCount: 18 }),
    ])
    const report = await getHintEfficacyReport({})
    expect(report.rows).toHaveLength(1)
    const row = report.rows[0]
    expect(row.hintId).toBe('hint-1')
    expect(row.injectedCount).toBe(50)
    expect(row.adoptedCount).toBe(20)
    expect(row.effectiveCount).toBe(18)
    // Beta(3,3) posterior mean (18+3)/(20+6) ≈ 0.8077.
    expect(row.efficacyRate).toBeCloseTo(0.8077, 3)
    expect(row.adoptionRate).toBe(0.4)
    expect(row.bucket).toBe('effective')
    expect(row.scope.orgName).toBe('Acme Corp')
    expect(row.scope.workspaceName).toBe('Web App')
    expect(row.scope.variantName).toBe('Production')
    expect(row.summary).toBe('Login button: use getByRole')
  })

  it('counts the corpus rollup buckets', async () => {
    findForEfficacyReport.mockResolvedValue([
      // effective — rated, above prior.
      makeHint({ _id: 'h-eff', adoptedCount: 20, effectiveCount: 18, injectedCount: 30 }),
      // dead weight — rated, below prior.
      makeHint({ _id: 'h-dead', adoptedCount: 20, effectiveCount: 2, injectedCount: 30, active: false }),
      // unrated — under the floor.
      makeHint({ _id: 'h-new', adoptedCount: 5, effectiveCount: 4, injectedCount: 10 }),
    ])
    const report = await getHintEfficacyReport({})
    expect(report.rollup.corpusSize).toBe(3)
    expect(report.rollup.effectiveCount).toBe(1)
    expect(report.rollup.deadWeightCount).toBe(1)
    expect(report.rollup.unratedCount).toBe(1)
    expect(report.rollup.totalAdoptions).toBe(45)
    expect(report.rollup.thresholds.ratedMinAdoptions).toBe(EFFICACY_RATED_MIN_ADOPTIONS)
    expect(report.rollup.thresholds.priorMean).toBe(0.5)
  })

  it('truncates the per-hint table but counts the full corpus in the rollup', async () => {
    // Corpus exceeds the cap: the table is sliced to `rowCap`, but the
    // rollup still counts every hint in scope (the read is uncapped).
    const corpusSize = EFFICACY_REPORT_ROW_CAP + 5
    findForEfficacyReport.mockResolvedValue(
      Array.from({ length: corpusSize }, (_, i) => makeHint({ _id: `h-${i}` })),
    )
    const report = await getHintEfficacyReport({})
    expect(report.truncated).toBe(true)
    expect(report.rowCap).toBe(EFFICACY_REPORT_ROW_CAP)
    expect(report.rows).toHaveLength(EFFICACY_REPORT_ROW_CAP)
    // The rollup reflects the FULL corpus, not the capped table.
    expect(report.rollup.corpusSize).toBe(corpusSize)
  })

  it('does not flag truncated when the corpus exactly fills the cap', async () => {
    // Exactly `rowCap` hints — every one is in the table, nothing
    // dropped, so `truncated` is false (the boundary is `>`, not `>=`).
    findForEfficacyReport.mockResolvedValue(
      Array.from({ length: EFFICACY_REPORT_ROW_CAP }, (_, i) => makeHint({ _id: `h-${i}` })),
    )
    const report = await getHintEfficacyReport({})
    expect(report.truncated).toBe(false)
    expect(report.rows).toHaveLength(EFFICACY_REPORT_ROW_CAP)
  })

  it('returns an empty report for an empty corpus', async () => {
    findForEfficacyReport.mockResolvedValue([])
    const report = await getHintEfficacyReport({})
    expect(report.rows).toEqual([])
    expect(report.rollup.corpusSize).toBe(0)
    expect(report.truncated).toBe(false)
  })

  it('reports a null adoptionRate for a never-injected hint', async () => {
    findForEfficacyReport.mockResolvedValue([
      makeHint({ injectedCount: 0, adoptedCount: 0, effectiveCount: 0 }),
    ])
    const report = await getHintEfficacyReport({})
    expect(report.rows[0].adoptionRate).toBeNull()
    expect(report.rows[0].bucket).toBe('unrated')
  })

  it('threads the scope filter into the corpus reader', async () => {
    findForEfficacyReport.mockResolvedValue([])
    await getHintEfficacyReport({ workspaceId: 'ws-9', variantId: 'var-9' })
    expect(findForEfficacyReport).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'ws-9', variantId: 'var-9' }),
    )
  })
})
