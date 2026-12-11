/**
 * Unit tests for the auditor scores service.
 *
 * Covers the auditor-domain interpretation layer:
 *   - dimension value normalization (boundary + out-of-range clamp)
 *   - buildResponseFromScores per-dimension + tqi mean math
 *   - fetchScoresForRun orchestration against a stubbed repo
 *
 * Score-name parsing helpers (`parseScoreName`, `rowsToScoreEntries`,
 * `extractSchemaVersion`) were removed alongside the
 * read-path atomic swap — the new read source is the typed
 * `IRunScore` shape from Mongo, not name-encoded provider records.
 */
import { describe, it, expect, vi } from 'vitest'
import type { MetricsRepository } from '@server/infrastructure/bi/index.js'
import type { IRunScore } from '@server/db/biModels/RunScore.js'
import {
  normalizeDimensionValue,
  buildResponseFromScores,
  fetchScoresForRun,
  type ScoreEntry,
} from '../scoresService.js'

describe('normalizeDimensionValue', () => {
  // All five dimensions are on a uniform 0..4 scale with
  // higher = better. Normalization is just `value / 4`.
  it.each([
    ['behaviorCorrectness', 0, 0],
    ['behaviorCorrectness', 4, 1],
    ['behaviorCorrectness', 2, 0.5],
    ['assertionQuality', 4, 1],
    ['flakeResistance', 4, 1],   // No inversion — higher = better is already the contract.
    ['flakeResistance', 0, 0],
    ['locatorStrategy', 3, 0.75],
    ['maintainability', 1, 0.25],
  ] as const)('normalizes %s value %d to %d', (dim, raw, normalized) => {
    expect(normalizeDimensionValue(dim, raw)).toBe(normalized)
  })

  it('clamps out-of-range values to [0, 1]', () => {
    expect(normalizeDimensionValue('behaviorCorrectness', 99)).toBe(1)
    expect(normalizeDimensionValue('behaviorCorrectness', -1)).toBe(0)
  })

  it('returns null for non-graded dimensions (flags, tqi, unknown)', () => {
    // Anti-pattern flags aren't on the graded 0–4 axis.
    expect(normalizeDimensionValue('emptyAssertion', 1)).toBeNull()
    expect(normalizeDimensionValue('urlRegexOr', 1)).toBeNull()
    expect(normalizeDimensionValue('silentSkipGuard', 0)).toBeNull()
    // The composite is reported directly on its own scale (0..100).
    expect(normalizeDimensionValue('tqi', 75)).toBeNull()
    // Unknown dimension → null.
    expect(normalizeDimensionValue('madeUpDimension', 42)).toBeNull()
  })
})

describe('buildResponseFromScores', () => {
  it('builds an empty summary for an empty score list', () => {
    const res = buildResponseFromScores('run-1', [])
    expect(res.runId).toBe('run-1')
    expect(res.scores).toEqual([])
    expect(res.summary).toEqual({
      tqi: 0,
      perDimension: {},
      testCount: 0,
    })
  })

  it('computes per-dimension raw averages across multiple tests', () => {
    const scores: ScoreEntry[] = [
      { testName: 'create-user', dimension: 'behaviorCorrectness', value: 4 },
      { testName: 'create-user', dimension: 'assertionQuality', value: 4 },
      { testName: 'create-user', dimension: 'flakeResistance', value: 4 },
      { testName: 'create-user', dimension: 'locatorStrategy', value: 3 },
      { testName: 'create-user', dimension: 'maintainability', value: 2 },
      { testName: 'search-users', dimension: 'behaviorCorrectness', value: 2 },
      { testName: 'search-users', dimension: 'assertionQuality', value: 2 },
      { testName: 'search-users', dimension: 'flakeResistance', value: 2 },
      { testName: 'search-users', dimension: 'locatorStrategy', value: 1 },
      { testName: 'search-users', dimension: 'maintainability', value: 0 },
    ]
    const res = buildResponseFromScores('run-1', scores)
    expect(res.summary.testCount).toBe(2)
    expect(res.summary.perDimension.behaviorCorrectness).toBe(3)
    expect(res.summary.perDimension.assertionQuality).toBe(3)
    expect(res.summary.perDimension.flakeResistance).toBe(3)
    expect(res.summary.perDimension.locatorStrategy).toBe(2)
    expect(res.summary.perDimension.maintainability).toBe(1)
  })

  it('averages per-test tqi scores into summary.tqi (does NOT re-derive from leaves)', () => {
    // Two tests, persisted tqi values 80 and 60 → summary.tqi = 70.
    // Note: leaves are also present here but the summary doesn't
    // recompute — it just averages the persisted tqi values.
    const scores: ScoreEntry[] = [
      { testName: 'a', dimension: 'tqi', value: 80 },
      { testName: 'a', dimension: 'behaviorCorrectness', value: 3 },
      { testName: 'b', dimension: 'tqi', value: 60 },
      { testName: 'b', dimension: 'behaviorCorrectness', value: 2 },
    ]
    const res = buildResponseFromScores('run-1', scores)
    expect(res.summary.tqi).toBe(70)
  })

  it('returns tqi=0 when no per-test tqi entries are present (legacy / failed audits)', () => {
    const scores: ScoreEntry[] = [
      { testName: 'a', dimension: 'behaviorCorrectness', value: 4 },
    ]
    const res = buildResponseFromScores('run-1', scores)
    expect(res.summary.tqi).toBe(0)
  })

  it('excludes anti-pattern flags from perDimension + tqi math', () => {
    const scores: ScoreEntry[] = [
      { testName: 'a', dimension: 'behaviorCorrectness', value: 4 },
      { testName: 'a', dimension: 'emptyAssertion', value: 1 },
      { testName: 'a', dimension: 'urlRegexOr', value: 0 },
      { testName: 'a', dimension: 'silentSkipGuard', value: 1 },
      { testName: 'a', dimension: 'tqi', value: 75 },
    ]
    const res = buildResponseFromScores('run-1', scores)
    // perDimension only carries graded dimensions.
    expect(res.summary.perDimension.behaviorCorrectness).toBe(4)
    expect(res.summary.perDimension).not.toHaveProperty('emptyAssertion')
    // tqi summary comes from the persisted tqi score, not derived.
    expect(res.summary.tqi).toBe(75)
  })

  it('sorts scores deterministically by (testName, dimension)', () => {
    const scores: ScoreEntry[] = [
      { testName: 'b', dimension: 'behaviorCorrectness', value: 1 },
      { testName: 'a', dimension: 'flakeResistance', value: 1 },
      { testName: 'a', dimension: 'behaviorCorrectness', value: 2 },
    ]
    const res = buildResponseFromScores('run-1', scores)
    expect(res.scores.map((s) => `${s.testName}.${s.dimension}`)).toEqual([
      'a.behaviorCorrectness',
      'a.flakeResistance',
      'b.behaviorCorrectness',
    ])
  })
})

describe('fetchScoresForRun (Mongo-canonical)', () => {
  // Build a stub repo exposing only the method this function uses.
  // The cast is sound because fetchScoresForRun never touches the
  // other MetricsRepository methods.
  function stubRepo(rows: IRunScore[]): MetricsRepository {
    return {
      findRunScoresByRunId: vi.fn(async () => rows),
    } as unknown as MetricsRepository
  }

  /** Helper — build a minimal IRunScore stub. The Document base
   * fields aren't exercised by the read path so the structural cast
   * is sound. */
  function row(partial: Partial<IRunScore> & {
    testName: string
    tqi: number
    behaviorCorrectness: number
    assertionQuality: number
    flakeResistance: number
    locatorStrategy: number
    maintainability: number
  }): IRunScore {
    return {
      _id: 'test',
      runId: 'run-x',
      workspaceId: 'ws-test',
      schemaVersion: 2,
      createdAt: new Date(0),
      evidence: {
        actionPerformed: '', strongestAssertion: '', behaviorEvidence: '',
        flakeEvidence: '', locatorEvidence: '', maintainabilityEvidence: '',
      },
      antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: false, cantFail: false, caughtCheck: false, signInPageCheck: false, yesNoCheck: false },
      ...partial,
    } as unknown as IRunScore
  }

  it('returns an empty envelope when the repo has no rows for the run', async () => {
    const res = await fetchScoresForRun('run-1', { repo: stubRepo([]) })
    expect(res).toEqual({
      runId: 'run-1',
      scores: [],
      summary: { tqi: 0, perDimension: {}, testCount: 0 },
    })
  })

  it('flattens runScore rows into the response envelope with TQI mean math', async () => {
    // Two tests with persisted tqi values 80 and 60 → summary.tqi = 70.
    const rows = [
      row({ testName: 't1', tqi: 80, behaviorCorrectness: 4, assertionQuality: 4, flakeResistance: 3, locatorStrategy: 3, maintainability: 2 }),
      row({ testName: 't2', tqi: 60, behaviorCorrectness: 2, assertionQuality: 3, flakeResistance: 3, locatorStrategy: 2, maintainability: 1 }),
    ]
    const res = await fetchScoresForRun('run-abc', { repo: stubRepo(rows) })
    expect(res.summary.testCount).toBe(2)
    expect(res.summary.tqi).toBe(70)
    // 14 entries per row: tqi + 5 dimensions + 8 anti-pattern flags.
    expect(res.scores.length).toBe(28)
  })

  it('surfaces summary.schemaVersion from the first row', async () => {
    const rows = [
      row({ testName: 't', tqi: 75, behaviorCorrectness: 3, assertionQuality: 3, flakeResistance: 3, locatorStrategy: 3, maintainability: 3, schemaVersion: 2 }),
    ]
    const res = await fetchScoresForRun('run-y', { repo: stubRepo(rows) })
    expect(res.summary.schemaVersion).toBe(2)
  })

  it('passes the runId through to the repo', async () => {
    const fetchMock = vi.fn(async () => [] as IRunScore[])
    const repo = { findRunScoresByRunId: fetchMock } as unknown as MetricsRepository
    await fetchScoresForRun('run-passthrough', { repo })
    expect(fetchMock).toHaveBeenCalledWith('run-passthrough')
  })

  it('emits anti-pattern flag entries as 0/1 scores (Phoenix-compatible shape)', async () => {
    const rows = [
      row({
        testName: 't1', tqi: 50,
        behaviorCorrectness: 1, assertionQuality: 0, flakeResistance: 4, locatorStrategy: 4, maintainability: 3,
        antiPatterns: { emptyAssertion: true, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: false, cantFail: false, caughtCheck: false, signInPageCheck: false, yesNoCheck: false },
      }),
    ]
    const res = await fetchScoresForRun('run-flagged', { repo: stubRepo(rows) })
    const flags = res.scores.filter(s => ['emptyAssertion', 'urlRegexOr', 'silentSkipGuard'].includes(s.dimension))
    expect(flags).toHaveLength(3)
    expect(flags.find(f => f.dimension === 'emptyAssertion')?.value).toBe(1)
    expect(flags.find(f => f.dimension === 'urlRegexOr')?.value).toBe(0)
  })

  it('emits the yes-or-no check flag as a 0/1 score', async () => {
    const flagged = row({ testName: 't1', tqi: 50, behaviorCorrectness: 3, assertionQuality: 3, flakeResistance: 3, locatorStrategy: 3, maintainability: 2 })
    ;(flagged as unknown as { antiPatterns: Record<string, boolean> }).antiPatterns.yesNoCheck = true
    const res = await fetchScoresForRun('run-yes-no', { repo: stubRepo([flagged]) })
    expect(res.scores.find(s => s.dimension === 'yesNoCheck')?.value).toBe(1)
  })
})
