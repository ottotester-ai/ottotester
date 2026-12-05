/**
 * Unit tests for the quality detail report builders.
 *
 * The domain repos that resolve scope display-names are mocked with
 * a fixed org/workspace/application/variant universe; the BI metrics
 * repository is injected via the test seam. Tests assert the row
 * mapping, the plan-to-(plan,test) flattening, the truncation flag,
 * and the derived efficiency block.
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

import {
  __setMetricsRepositoryForTests,
  __resetMetricsRepositoryForTests,
  type MetricsRepository,
} from '@server/infrastructure/bi/mongoMetricsRepository.js'
import {
  getTestQualityReport,
  getPlanQualityReport,
  getHealQualityReport,
  getTestCostReport,
} from '../qualityReports.js'
import { planQualityReportToCsv } from '../qualityReportsCsv.js'
import { MIXED_PLAN_REVIEWS } from './mixedPlanReviews.js'

/** A priced model so the efficiency block can compute a cost. At
 * 100/200 cents-per-1M, 1M prompt + 0.5M completion tokens costs
 * exactly 200 cents. */
const PRICING = [
  {
    _id: 'p1',
    namePattern: 'openrouter:test-model',
    provider: 'openrouter',
    inputCentsPer1M: 100,
    outputCentsPer1M: 200,
  },
]

function makeRepo(over: Partial<MetricsRepository>): MetricsRepository {
  return {
    findRunScores: vi.fn(async () => []),
    findRunPlanScores: vi.fn(async () => []),
    findRunHealScores: vi.fn(async () => []),
    findCandidateScores: vi.fn(async () => []),
    aggregateCandidatePassStats: vi.fn(async () => []),
    findAgentExecutionsByRunIds: vi.fn(async () => []),
    distinctRunIdsForModel: vi.fn(async () => []),
    listModelPricing: vi.fn(async () => PRICING),
    ...over,
  } as unknown as MetricsRepository
}

const TEST_SCORE = {
  runId: 'run-1',
  workspaceId: 'ws-1',
  applicationId: 'app-1',
  variantId: 'var-1',
  testName: 'Checkout adds item',
  evidence: {
    actionPerformed: 'a',
    strongestAssertion: 'b',
    behaviorEvidence: 'c',
    flakeEvidence: 'd',
    locatorEvidence: 'e',
    maintainabilityEvidence: 'f',
  },
  behaviorCorrectness: 4,
  assertionQuality: 3,
  flakeResistance: 4,
  locatorStrategy: 3,
  maintainability: 4,
  tqi: 80,
  antiPatterns: { emptyAssertion: false, urlRegexOr: true, silentSkipGuard: false, wholePageVisible: true },
  generatedByModel: 'openrouter:test-model',
  generationTokens: { promptTokens: 1_000_000, completionTokens: 500_000, totalTokens: 1_500_000 },
  // Stamped by the auditor at the rates in force then, not
  // re-derived here from whatever the catalog says today.
  generationCostCents: 200,
  schemaVersion: 2,
  createdAt: new Date('2026-05-19T12:00:00Z'),
}

const PLAN_SCORE = {
  runId: 'run-1',
  workspaceId: 'ws-1',
  applicationId: 'app-1',
  variantId: 'var-1',
  evidence: {
    requestSummary: 'cover the funnel',
    objectiveEvidence: 'Covers checkout; misses guest-checkout (grounded under-reach).',
  },
  objectiveCompletion: 4,
  pqi: 72,
  tests: [
    {
      testName: 't1',
      evidence: { representativeStep: 's1', strongestExpect: 'e1' },
      oracleQuality: 4,
      stepExecutability: 3,
    },
    {
      testName: 't2',
      evidence: { representativeStep: 's2', strongestExpect: 'e2' },
      oracleQuality: 3,
      stepExecutability: 3,
    },
  ],
  flags: {
    testWithNoExpects: 0,
    outcomeStepMissingExpect: 0,
    weakExpect: 1,
    duplicateTestNames: 0,
    missingFixtureForRole: 0,
  },
  planningTokens: { promptTokens: 1_000_000, completionTokens: 500_000, totalTokens: 1_500_000 },
  planningCostCents: 200,
  schemaVersion: 1,
  createdAt: new Date('2026-05-19T12:00:00Z'),
}

const HEAL_SCORE = {
  runId: 'run-1',
  workspaceId: 'ws-1',
  applicationId: 'app-1',
  variantId: 'var-1',
  testName: 'Checkout adds item',
  evidence: {
    failureContext: 'fc',
    repairEvidence: 're',
    intentEvidence: 'ie',
    oracleEvidence: 'oe',
    patchEvidence: 'pe',
  },
  intentPreservation: 4,
  repairCorrectness: 3,
  oraclePreservation: 4,
  patchMinimality: 3,
  hqi: 78,
  deltaFlags: {
    introducedEmptyAssertion: false,
    introducedUrlRegexOr: true,
    introducedSilentSkipGuard: false,
    introducedWholePageVisible: true,
    testRemovedOrSkipped: false,
    assertionCountDelta: -1,
    healedTestPassed: true,
  },
  healedByModel: 'openrouter:test-model',
  healingTokens: { promptTokens: 1_000_000, completionTokens: 500_000, totalTokens: 1_500_000 },
  healingCostCents: 200,
  schemaVersion: 2,
  createdAt: new Date('2026-05-19T12:00:00Z'),
}

beforeEach(() => {
  __resetMetricsRepositoryForTests()
})

async function planReportOf(plans: unknown[]) {
  __setMetricsRepositoryForTests(makeRepo({ findRunPlanScores: vi.fn(async () => plans as never) }))
  return getPlanQualityReport({})
}

describe('getTestQualityReport', () => {
  it('maps a runScore to a row with resolved scope, tokens, scores and evidence', async () => {
    __setMetricsRepositoryForTests(makeRepo({ findRunScores: vi.fn(async () => [TEST_SCORE as never]) }))
    const report = await getTestQualityReport({})
    expect(report.rows).toHaveLength(1)
    const row = report.rows[0]
    expect(row.scope).toEqual({
      orgId: 'org-1',
      orgName: 'Acme Corp',
      workspaceId: 'ws-1',
      workspaceName: 'Web App',
      applicationId: 'app-1',
      applicationName: 'Storefront',
      variantId: 'var-1',
      variantName: 'Production',
    })
    expect(row.tqi).toBe(80)
    expect(row.model).toBe('openrouter:test-model')
    expect(row.tokens).toEqual({ promptTokens: 1_000_000, completionTokens: 500_000, totalTokens: 1_500_000 })
    expect(row.antiPatterns.urlRegexOr).toBe(true)
    expect(row.antiPatterns.wholePageVisible).toBe(true)
    expect(row.evidence.actionPerformed).toBe('a')
  })

  it('reports the cost stamped on the row, not a recomputed one', async () => {
    __setMetricsRepositoryForTests(makeRepo({ findRunScores: vi.fn(async () => [TEST_SCORE as never]) }))
    const { rows } = await getTestQualityReport({})
    // The stamped figure, surfaced verbatim.
    expect(rows[0].efficiency.costCents).toBe(200)
    // qiPerDollar = tqi / (cents / 100) = 80 / 2 = 40.
    expect(rows[0].efficiency.qiPerDollar).toBe(40)
    // qiPer1MTokens = 80 * 1e6 / 1.5e6 = 53.33.
    expect(rows[0].efficiency.qiPer1MTokens).toBeCloseTo(53.33, 1)
  })

  it('leaves cost null when nothing was stamped, but still computes per-token efficiency', async () => {
    // No stored cost: the row predates the stamp, or its model had no rate
    // card when it was audited. Either way the report must not fill the gap
    // from today's prices.
    const unpriced = { ...TEST_SCORE, generationCostCents: undefined }
    __setMetricsRepositoryForTests(makeRepo({ findRunScores: vi.fn(async () => [unpriced as never]) }))
    const { rows } = await getTestQualityReport({})
    expect(rows[0].efficiency.costCents).toBeNull()
    expect(rows[0].efficiency.qiPerDollar).toBeNull()
    expect(rows[0].efficiency.qiPer1MTokens).toBeCloseTo(53.33, 1)
  })

  it('returns a null efficiency block when no tokens were captured', async () => {
    const noTokens = { ...TEST_SCORE, generationTokens: undefined }
    __setMetricsRepositoryForTests(makeRepo({ findRunScores: vi.fn(async () => [noTokens as never]) }))
    const { rows } = await getTestQualityReport({})
    expect(rows[0].tokens).toBeNull()
    expect(rows[0].efficiency).toEqual({ costCents: null, qiPerDollar: null, qiPer1MTokens: null })
  })
})

describe('getPlanQualityReport', () => {
  it('flattens a plan into one row per (plan, test)', async () => {
    __setMetricsRepositoryForTests(
      makeRepo({
        findRunPlanScores: vi.fn(async () => [PLAN_SCORE as never]),
        findAgentExecutionsByRunIds: vi.fn(async () => [
          { runId: 'run-1', agent: 'planner', agentModel: 'openrouter:test-model' } as never,
        ]),
      }),
    )
    const { rows } = await getPlanQualityReport({})
    expect(rows).toHaveLength(2)
    expect(rows.map(r => r.testName)).toEqual(['t1', 't2'])
    // Plan-level fields repeat across the two test rows.
    expect(rows[0].pqi).toBe(72)
    expect(rows[1].pqi).toBe(72)
    expect(rows[0].model).toBe('openrouter:test-model')
    expect(rows[0].oracleQuality).toBe(4)
    expect(rows[0].testEvidence).toEqual({ representativeStep: 's1', strongestExpect: 'e1' })
    // An older plan's one objective score repeats on each of its rows.
    expect(rows.map(r => r.objectiveCompletion)).toEqual([4, 4])
    expect(rows[0].objectiveEvidence).toMatch(/Covers checkout/)
    expect(rows[0].planEvidence).toEqual({ requestSummary: 'cover the funnel' })
  })

  it('emits a single placeholder row for a zero-test plan', async () => {
    const emptyPlan = { ...PLAN_SCORE, tests: [] }
    __setMetricsRepositoryForTests(
      makeRepo({ findRunPlanScores: vi.fn(async () => [emptyPlan as never]) }),
    )
    const { rows } = await getPlanQualityReport({})
    expect(rows).toHaveLength(1)
    expect(rows[0].testName).toBeNull()
    expect(rows[0].oracleQuality).toBeNull()
    expect(rows[0].testEvidence).toBeNull()
    expect(rows[0].pqi).toBe(72)
  })

  it('leaves model null when no planner AgentExecution row exists', async () => {
    __setMetricsRepositoryForTests(
      makeRepo({ findRunPlanScores: vi.fn(async () => [PLAN_SCORE as never]) }),
    )
    const { rows } = await getPlanQualityReport({})
    expect(rows[0].model).toBeNull()
  })

  it('shows no objective words for an older row that saved none', async () => {
    // An older RunPlanScore carried `coverageEvidence` and no
    // `objectiveEvidence`; the row says so with null, not `undefined`.
    const legacyRow = { ...PLAN_SCORE, evidence: { requestSummary: 'legacy' } }
    __setMetricsRepositoryForTests(
      makeRepo({ findRunPlanScores: vi.fn(async () => [legacyRow as never]) }),
    )
    const { rows } = await getPlanQualityReport({})
    expect(rows[0].objectiveEvidence).toBeNull()
    expect(rows[0].objectiveCompletion).toBe(4)
  })

  it('reads each test\'s own objective score on newer plans and the plan-wide one on older plans', async () => {
    const { rows } = await planReportOf(MIXED_PLAN_REVIEWS)
    expect(rows.map(r => [r.runId, r.testName, r.objectiveCompletion, r.objectiveEvidence, r.objectivePlanWide])).toEqual([
      ['v5-one', 'only', 2, 'Only words', false],
      ['v5-three', 'a', 4, 'A words', false],
      ['v5-three', 'b', 0, null, false],
      ['v5-three', 'c', 3, 'C words', false],
      ['v4', 'old-1', 3, 'Plan-wide words', true],
      ['v4', 'old-2', 3, 'Plan-wide words', true],
      // A newer plan with no tests has no objective score or words.
      ['v5-empty', null, null, null, false],
      // An older one keeps its plan-wide values.
      ['v4-empty', null, 1, 'Empty plan words', true],
    ])
    for (const r of rows) expect(r.planEvidence).not.toHaveProperty('objectiveEvidence')
  })

  it('puts each row\'s own objective words in the CSV\'s "Evidence: objective" column', async () => {
    const report = await planReportOf(MIXED_PLAN_REVIEWS)
    const [header, ...lines] = planQualityReportToCsv(report.rows, 'full').trim().split(/\r?\n/)
    const column = header!.split(',').indexOf('Evidence: objective')
    expect(column).toBeGreaterThan(-1)
    // No cell here holds a comma, so a plain split finds the column.
    expect(lines.map(l => l.split(',')[column])).toEqual([
      'Only words', 'A words', '', 'C words', 'Plan-wide words', 'Plan-wide words', '', 'Empty plan words',
    ])
  })
})

describe('getHealQualityReport', () => {
  it('maps a runHealScore to a row with resolved scope, tokens, scores and evidence', async () => {
    __setMetricsRepositoryForTests(
      makeRepo({ findRunHealScores: vi.fn(async () => [HEAL_SCORE as never]) }),
    )
    const report = await getHealQualityReport({})
    expect(report.rows).toHaveLength(1)
    const row = report.rows[0]
    expect(row.scope).toEqual({
      orgId: 'org-1',
      orgName: 'Acme Corp',
      workspaceId: 'ws-1',
      workspaceName: 'Web App',
      applicationId: 'app-1',
      applicationName: 'Storefront',
      variantId: 'var-1',
      variantName: 'Production',
    })
    expect(row.hqi).toBe(78)
    expect(row.band).toBe('good')
    expect(row.model).toBe('openrouter:test-model')
    expect(row.tokens).toEqual({ promptTokens: 1_000_000, completionTokens: 500_000, totalTokens: 1_500_000 })
    expect(row.intentPreservation).toBe(4)
    expect(row.repairCorrectness).toBe(3)
    expect(row.deltaFlags.introducedUrlRegexOr).toBe(true)
    expect(row.deltaFlags.introducedWholePageVisible).toBe(true)
    expect(row.deltaFlags.assertionCountDelta).toBe(-1)
    expect(row.deltaFlags.healedTestPassed).toBe(true)
    expect(row.evidence.failureContext).toBe('fc')
    expect(row.evidence.repairEvidence).toBe('re')
  })

  it('reports the cost stamped on the row, not a recomputed one', async () => {
    __setMetricsRepositoryForTests(
      makeRepo({ findRunHealScores: vi.fn(async () => [HEAL_SCORE as never]) }),
    )
    const { rows } = await getHealQualityReport({})
    // The stamped figure, surfaced verbatim.
    expect(rows[0].efficiency.costCents).toBe(200)
    // qiPerDollar = hqi / (cents / 100) = 78 / 2 = 39.
    expect(rows[0].efficiency.qiPerDollar).toBe(39)
    // qiPer1MTokens = 78 * 1e6 / 1.5e6 = 52.
    expect(rows[0].efficiency.qiPer1MTokens).toBeCloseTo(52, 1)
  })

  it('returns a null efficiency block when no tokens were captured', async () => {
    const noTokens = { ...HEAL_SCORE, healingTokens: undefined }
    __setMetricsRepositoryForTests(
      makeRepo({ findRunHealScores: vi.fn(async () => [noTokens as never]) }),
    )
    const { rows } = await getHealQualityReport({})
    expect(rows[0].tokens).toBeNull()
    expect(rows[0].efficiency).toEqual({ costCents: null, qiPerDollar: null, qiPer1MTokens: null })
  })

  it('leaves model null on rows predating model attribution', async () => {
    const noModel = { ...HEAL_SCORE, healedByModel: undefined }
    __setMetricsRepositoryForTests(
      makeRepo({ findRunHealScores: vi.fn(async () => [noModel as never]) }),
    )
    const { rows } = await getHealQualityReport({})
    expect(rows[0].model).toBeNull()
  })

  it('flags truncated when the heal-score query returns the row cap', async () => {
    const many = Array.from({ length: 3000 }, (_, i) => ({ ...HEAL_SCORE, testName: `t${i}` }))
    __setMetricsRepositoryForTests(
      makeRepo({ findRunHealScores: vi.fn(async () => many as never) }),
    )
    const report = await getHealQualityReport({})
    expect(report.truncated).toBe(true)
    expect(report.rowCap).toBe(3000)
  })
})

describe('truncation', () => {
  it('flags truncated when the score query returns the row cap', async () => {
    const many = Array.from({ length: 3000 }, (_, i) => ({ ...TEST_SCORE, testName: `t${i}` }))
    __setMetricsRepositoryForTests(makeRepo({ findRunScores: vi.fn(async () => many as never) }))
    const report = await getTestQualityReport({})
    expect(report.truncated).toBe(true)
    expect(report.rowCap).toBe(3000)
  })

  it('does not flag truncated below the cap', async () => {
    __setMetricsRepositoryForTests(makeRepo({ findRunScores: vi.fn(async () => [TEST_SCORE as never]) }))
    const report = await getTestQualityReport({})
    expect(report.truncated).toBe(false)
  })
})

describe('row-level Model filter', () => {
  it('test-quality pushes the generator model to the DB fetch (server-side, cap-safe)', async () => {
    const findRunScores = vi.fn(async () => [TEST_SCORE as never])
    __setMetricsRepositoryForTests(makeRepo({ findRunScores }))
    await getTestQualityReport({ modelSpec: 'openrouter:test-model' })
    expect(findRunScores).toHaveBeenCalledWith(
      expect.objectContaining({ generatedByModel: 'openrouter:test-model' }),
    )
  })

  it('test-quality omits the model predicate when no model is selected', async () => {
    const findRunScores = vi.fn(async () => [TEST_SCORE as never])
    __setMetricsRepositoryForTests(makeRepo({ findRunScores }))
    await getTestQualityReport({})
    expect(findRunScores).not.toHaveBeenCalledWith(
      expect.objectContaining({ generatedByModel: expect.anything() }),
    )
  })

  it('heal-quality pushes the healer model to the DB fetch', async () => {
    const findRunHealScores = vi.fn(async () => [HEAL_SCORE as never])
    __setMetricsRepositoryForTests(makeRepo({ findRunHealScores }))
    await getHealQualityReport({ modelSpec: 'openrouter:test-model' })
    expect(findRunHealScores).toHaveBeenCalledWith(
      expect.objectContaining({ healedByModel: 'openrouter:test-model' }),
    )
  })

  it('plan-quality pre-narrows by runIds and keeps only rows the PLANNER produced with the model (Unknown excluded)', async () => {
    // Two runs pass the pre-narrow (both USED the model somewhere), but only
    // run-1's PLANNER used it; run-2 has no planner AgentExecution → Unknown.
    const distinctRunIdsForModel = vi.fn(async () => ['run-1', 'run-2'])
    const findRunPlanScores = vi.fn(async () => [
      PLAN_SCORE as never,
      { ...PLAN_SCORE, runId: 'run-2' } as never,
    ])
    const findAgentExecutionsByRunIds = vi.fn(async () => [
      { runId: 'run-1', agent: 'planner', agentModel: 'openrouter:test-model' } as never,
    ])
    __setMetricsRepositoryForTests(
      makeRepo({ distinctRunIdsForModel, findRunPlanScores, findAgentExecutionsByRunIds }),
    )
    const report = await getPlanQualityReport({ modelSpec: 'openrouter:test-model' })
    // Pre-narrow resolved, and the fetch was constrained to those run ids.
    expect(distinctRunIdsForModel).toHaveBeenCalled()
    expect(findRunPlanScores).toHaveBeenCalledWith(
      expect.objectContaining({ runIds: ['run-1', 'run-2'] }),
    )
    // Only run-1 survives the exact planner-model filter; run-2 (Unknown) is gone.
    expect(report.rows.length).toBeGreaterThan(0)
    expect(report.rows.every(r => r.runId === 'run-1')).toBe(true)
    expect(report.rows.every(r => r.model === 'openrouter:test-model')).toBe(true)
  })
})

/**
 * The reports must not price anything.
 *
 * They used to load the catalog on every request and recompute each row's
 * cost from it, so a row was repriced whenever the price list moved — and
 * since model prices generally fall, older work reported a cost lower than
 * was ever paid for it, while its quality-per-dollar looked better than it
 * was. The figure is now stamped when the artifact is audited and only read
 * here.
 */
describe('quality reports read the stamped cost, never the catalog', () => {
  it('does not read the pricing catalog at all', async () => {
    const listModelPricing = vi.fn(async () => PRICING) as never
    __setMetricsRepositoryForTests(
      makeRepo({ findRunScores: vi.fn(async () => [TEST_SCORE as never]), listModelPricing }),
    )
    const { rows } = await getTestQualityReport({})
    expect(rows[0].efficiency.costCents).toBe(200)
    // The strongest form of the claim: not "it happens to agree with the
    // catalog today", but that the catalog is never consulted.
    expect(listModelPricing).not.toHaveBeenCalled()
  })

  it('reports the same cost after the price list changes', async () => {
    const score = { ...TEST_SCORE, generationCostCents: 200 }
    __setMetricsRepositoryForTests(
      makeRepo({ findRunScores: vi.fn(async () => [score as never]) }),
    )
    const before = (await getTestQualityReport({})).rows[0].efficiency

    // The model gets ten times cheaper overnight. The work that was already
    // paid for at the old rate must still report what it cost.
    __setMetricsRepositoryForTests(
      makeRepo({
        findRunScores: vi.fn(async () => [score as never]),
        listModelPricing: vi.fn(async () => [
          { namePattern: 'openai:gpt-5.4-mini', provider: null, inputCentsPer1M: 10, outputCentsPer1M: 20 },
        ] as never),
      }),
    )
    const after = (await getTestQualityReport({})).rows[0].efficiency

    expect(after.costCents).toBe(200)
    expect(after.costCents).toBe(before.costCents)
    expect(after.qiPerDollar).toBe(before.qiPerDollar)
  })

  it('holds for the heal and plan reports too', async () => {
    const healPricing = vi.fn(async () => PRICING) as never
    __setMetricsRepositoryForTests(
      makeRepo({ findRunHealScores: vi.fn(async () => [HEAL_SCORE as never]), listModelPricing: healPricing }),
    )
    expect((await getHealQualityReport({})).rows[0].efficiency.costCents).toBe(200)
    expect(healPricing).not.toHaveBeenCalled()

    const planPricing = vi.fn(async () => PRICING) as never
    __setMetricsRepositoryForTests(
      makeRepo({ findRunPlanScores: vi.fn(async () => [PLAN_SCORE as never]), listModelPricing: planPricing }),
    )
    expect((await getPlanQualityReport({})).rows[0].efficiency.costCents).toBe(200)
    expect(planPricing).not.toHaveBeenCalled()
  })
})

describe('getTestCostReport', () => {
  const candRow = (
    ordinal: number,
    pass: 'proposer' | 'refiner',
    costCents: number | null,
    candidateTestId: string | null,
  ) => ({
    proposalId: 'prop-1',
    candidateOrdinal: ordinal,
    pass,
    candidateTestId,
    proposalPassCostCents: costCents,
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    variantId: 'var-1',
    createdAt: new Date('2026-05-19T12:00:00Z'),
  })

  // prop-1: 5 proposer candidates (cost 500 on every row, repeated) and 3
  // refiner survivors (cost 300). Candidate ordinal 2 is the surviving test
  // tc-1; both its passes carry the test id. The denominator is the ROW
  // count per (proposal, pass) — 5 and 3 — recovered from all the rows.
  const PROPOSER_ROWS = [0, 1, 2, 3, 4].map(o => candRow(o, 'proposer', 500, o === 2 ? 'tc-1' : null))
  const REFINER_ROWS = [0, 2, 4].map(o => candRow(o, 'refiner', 300, o === 2 ? 'tc-1' : null))

  const costRepo = (over: Partial<MetricsRepository> = {}) =>
    makeRepo({
      // Survivor lookup: the rows carrying a candidateTestId in the set.
      findCandidateScores: vi.fn(async (f: { candidateTestIds?: string[] }) => {
        if (f.candidateTestIds) {
          const want = new Set(f.candidateTestIds)
          return [...PROPOSER_ROWS, ...REFINER_ROWS].filter(
            r => r.candidateTestId && want.has(r.candidateTestId),
          ) as never
        }
        return [] as never
      }),
      // Exact per-(proposal, pass) count + cost, from the server-side group.
      aggregateCandidatePassStats: vi.fn(async (proposalIds: readonly string[]) =>
        proposalIds.includes('prop-1')
          ? [
              { proposalId: 'prop-1', pass: 'proposer', count: 5, costCents: 500 },
              { proposalId: 'prop-1', pass: 'refiner', count: 3, costCents: 300 },
            ]
          : [],
      ) as never,
      ...over,
    })

  it('sums a test cost across all four stages, dividing the shared ones', async () => {
    const gen = (over: object) => ({
      ...TEST_SCORE,
      testCaseId: 'tc-1',
      generationCostCents: 300,
      ...over,
    })
    __setMetricsRepositoryForTests(
      costRepo({
        // Two RunScore rows for the same (run, test) — a multi-test script
        // repeats the script cost; the report must count it ONCE per run.
        findRunScores: vi.fn(async () => [gen({}), gen({ testName: 'tc-1 second block' })] as never),
        findRunHealScores: vi.fn(
          async () => [{ ...HEAL_SCORE, testCaseId: 'tc-1', healingCostCents: 50 }] as never,
        ),
        findRunPlanScores: vi.fn(async () => [{ ...PLAN_SCORE, planningCostCents: 200 }] as never),
      }),
    )
    const { rows } = await getTestCostReport({})
    const row = rows.find(r => r.testCaseId === 'tc-1')!
    expect(row.proposalCents).toBe(200) // 500/5 + 300/3
    expect(row.planCents).toBe(100) // 200 plan cost ÷ 2 planned tests
    expect(row.generationCents).toBe(300) // deduped across the two rows of the one run
    expect(row.healCents).toBe(50)
    expect(row.totalCents).toBe(650)
    expect(row.proposalCandidateCount).toBe(5)
    expect(row.planTestCount).toBe(2)
    expect(row.healCount).toBe(1)
  })

  it('shows a dash (null) for stages with no priced work on record', async () => {
    __setMetricsRepositoryForTests(
      makeRepo({
        // tc-2 was generated but never proposed, planned, or healed.
        findRunScores: vi.fn(
          async () =>
            [{ ...TEST_SCORE, testCaseId: 'tc-2', generationCostCents: 120 }] as never,
        ),
        findRunHealScores: vi.fn(async () => [] as never),
        findRunPlanScores: vi.fn(async () => [] as never),
        findCandidateScores: vi.fn(async () => [] as never),
      }),
    )
    const { rows } = await getTestCostReport({})
    const row = rows.find(r => r.testCaseId === 'tc-2')!
    expect(row.proposalCents).toBeNull()
    expect(row.planCents).toBeNull()
    expect(row.healCents).toBeNull()
    expect(row.generationCents).toBe(120)
    expect(row.totalCents).toBe(120)
  })

  it('skips rows with no testCaseId (older data)', async () => {
    __setMetricsRepositoryForTests(
      makeRepo({
        findRunScores: vi.fn(async () => [{ ...TEST_SCORE, generationCostCents: 99 }] as never),
        findRunHealScores: vi.fn(async () => [] as never),
        findRunPlanScores: vi.fn(async () => [] as never),
        findCandidateScores: vi.fn(async () => [] as never),
      }),
    )
    const { rows } = await getTestCostReport({})
    expect(rows).toHaveLength(0)
  })
})
