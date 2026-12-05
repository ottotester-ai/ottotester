/**
 * Locks the PQI composite math + score fan-out for the
 * 3-dimension planner rubric (objectiveCompletion / oracleQuality /
 * stepExecutability), all three scored per test. Pure-function tests for
 * the composite, score-name assertions for the fan-out, no real LLM or
 * DB calls.
 */
import { describe, it, expect } from 'vitest'
import {
  capScores,
  computePqi,
  flattenResultToDimensions,
  PQI_WEIGHTS,
  scoreDisagreements,
  type AuditPlannerResult,
  type AuditPlannerTestResult,
  type PlannerScoreDisagreements,
} from '@server/application/agents/auditor/stages/planner.js'
import {
  scanPlannerPlan,
  type PlannerPreScanResult,
} from '@server/application/agents/auditor/stages/planner.preScan.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'
import type { TypedAssertion } from '@server/db/models/TestPlan.js'

const noDisagreements: PlannerScoreDisagreements = { flaggedButModelCatches: [], modelMissesButNotFlagged: [] }

function emptyPreScan(): PlannerPreScanResult {
  return {
    testWithNoExpects: { matched: false, offenders: [] },
    outcomeStepMissingExpect: { matched: false, offenders: [] },
    weakExpect: { matched: false, locations: [] },
    signInPageCheck: { matched: false, locations: [] },
    duplicateTestNames: { matched: false, duplicates: [] },
    missingFixtureForRole: { matched: false, offenders: [] },
    splitIdentityFields: { matched: false, offenders: [] },
    requiresNothingProvides: { matched: false, offenders: [] },
  }
}

const ev = { objectiveEvidence: 'o', representativeStep: 's', strongestExpect: 'e', faultCheck: 'f' }

/** One judged test with its three scores: objective, checks, steps. */
function judgedTest(testName: string, objectiveCompletion: number, oracleQuality: number, stepExecutability: number): AuditPlannerTestResult {
  return { testName, evidence: ev, objectiveCompletion, oracleQuality, stepExecutability }
}

function resultOf(overrides: Partial<AuditPlannerResult> = {}): AuditPlannerResult {
  return {
    planEvidence: { requestSummary: 'summary' },
    tests: [
      {
        testName: 'T1',
        evidence: { objectiveEvidence: 'objective evidence', representativeStep: 'step', strongestExpect: 'expect', faultCheck: 'fault check' },
        objectiveCompletion: 3,
        oracleQuality: 3,
        stepExecutability: 3,
      },
    ],
    ...overrides,
  }
}

// ── PQI weights ───────────────────────────────────────────────────

describe('PQI_WEIGHTS', () => {
  it('sums to 100 (fixed weights, no N/A redistribution)', () => {
    const total =
      PQI_WEIGHTS.objectiveCompletion + PQI_WEIGHTS.oracleQuality + PQI_WEIGHTS.stepExecutability
    expect(total).toBe(100)
  })
})

// ── computePqi ─────────────────────────────────────────────────────

describe('computePqi — three-dimension composite', () => {
  it('returns 100 for a perfect plan (4 across all dimensions)', () => {
    expect(computePqi(resultOf({ tests: [judgedTest('T1', 4, 4, 4)] }))).toBe(100)
  })

  it('returns 0 for a zero-across-the-board plan', () => {
    expect(computePqi(resultOf({ tests: [judgedTest('T1', 0, 0, 0)] }))).toBe(0)
  })

  it('all dimensions at 3 → 75 (weight-independent)', () => {
    expect(computePqi(resultOf())).toBe(75)
  })

  it('weights the dimensions per PQI_WEIGHTS (40/35/25)', () => {
    // objectiveCompletion 4 (100), oracleQuality 2 (50), stepExecutability 0 (0).
    // 0.40*100 + 0.35*50 + 0.25*0 = 57.5 → round 58.
    expect(computePqi(resultOf({ tests: [judgedTest('T1', 4, 2, 0)] }))).toBe(58)
  })

  it('is the mean of each test\'s weighted score', () => {
    // T1: all 4 → 100. T2: all 2 → 50. Mean 75.
    expect(computePqi(resultOf({ tests: [judgedTest('T1', 4, 4, 4), judgedTest('T2', 2, 2, 2)] }))).toBe(75)
  })

  it('takes each test\'s own objective score, not one for the plan', () => {
    // T1: 0.40*100 + 0.35*75 + 0.25*75 = 85. T2: 0.40*0 + 45 = 45. Mean 65.
    expect(computePqi(resultOf({ tests: [judgedTest('T1', 4, 3, 3), judgedTest('T2', 0, 3, 3)] }))).toBe(65)
  })

  it('rounds once at the end, not each test first', () => {
    // T1 (4, 2, 0) → 57.5, which alone rounds to 58.
    // T2 (0, 1, 0) → 8.75, which alone rounds to 9.
    // Rounding each first: (58 + 9) / 2 = 33.5 → 34. Rounding once:
    // (57.5 + 8.75) / 2 = 33.125 → 33.
    const r = resultOf({ tests: [judgedTest('T1', 4, 2, 0), judgedTest('T2', 0, 1, 0)] })
    expect(computePqi(r)).toBe(33)
  })
})

describe('computePqi — edge cases', () => {
  it('a plan with no tests scores 0', () => {
    expect(computePqi(resultOf({ tests: [] }))).toBe(0)
  })
})

describe('computePqi — malformed judge result is finite-guarded', () => {
  // `runJudge` returns the model's tool args without re-validating, so a
  // judge that OMITS a score field lets `undefined` reach computePqi.
  // That once produced NaN, which cast-failed the RunPlanScore Number
  // path and (best-effort write swallows the throw) silently dropped the
  // entire audit row. Every path must now stay finite + in range.

  it('a missing per-test oracleQuality yields a finite PQI, not NaN', () => {
    const r = resultOf({
      tests: [
        {
          testName: 'T1',
          evidence: ev,
          objectiveCompletion: 3,
          // oracleQuality omitted — `undefined` at runtime despite the type
          stepExecutability: 3,
        } as unknown as AuditPlannerResult['tests'][number],
      ],
    })
    const pqi = computePqi(r)
    expect(Number.isFinite(pqi)).toBe(true)
    expect(pqi).toBeGreaterThanOrEqual(0)
    expect(pqi).toBeLessThanOrEqual(100)
  })

  it('a missing per-test objectiveCompletion counts as 0 for that test', () => {
    const r = resultOf({ tests: [{ ...judgedTest('T1', 0, 4, 4), objectiveCompletion: undefined as unknown as number }] })
    // 0.35*100 + 0.25*100 = 60.
    expect(computePqi(r)).toBe(60)
  })
})

// ── flattenResultToDimensions ─────────────────────────────────────

describe('flattenResultToDimensions — score names and counts', () => {
  it('emits the expected fixed score names + per-test rows', () => {
    const r = resultOf()
    const names = flattenResultToDimensions(r, emptyPreScan(), noDisagreements).map(s => s.name)

    // Composite + plan-level
    expect(names).toContain('auditor.planner.pqi')
    expect(names).toContain('auditor.planner.testCount')
    // Scored per test now, never for the whole plan.
    expect(names).not.toContain('auditor.planner.objectiveCompletion')
    // Merged into objectiveCompletion — no longer emitted.
    expect(names).not.toContain('auditor.planner.instructionAdherence')

    // Pre-scan flag counts
    expect(names).toContain('auditor.planner.flags.testWithNoExpectsCount')
    expect(names).toContain('auditor.planner.flags.outcomeStepMissingExpectCount')
    expect(names).toContain('auditor.planner.flags.weakExpectCount')
    expect(names).toContain('auditor.planner.flags.duplicateTestNamesCount')
    expect(names).toContain('auditor.planner.flags.missingFixtureForRoleCount')

    expect(names).toContain('auditor.planner.schemaVersion')

    // Per-test — three dimensions (coverageContribution dropped)
    expect(names).toContain('auditor.planner.tests.t1.objectiveCompletion')
    expect(names).toContain('auditor.planner.tests.t1.oracleQuality')
    expect(names).toContain('auditor.planner.tests.t1.stepExecutability')
    expect(names).not.toContain('auditor.planner.tests.t1.coverageContribution')
  })

  it('gives each test its own objective score', () => {
    const r = resultOf({ tests: [judgedTest('Add a record', 4, 3, 3), judgedTest('Delete a record', 1, 3, 3)] })
    const byName = new Map(flattenResultToDimensions(r, emptyPreScan(), noDisagreements).map(s => [s.name, s.value]))
    expect(byName.get('auditor.planner.tests.add-a-record.objectiveCompletion')).toBe(4)
    expect(byName.get('auditor.planner.tests.delete-a-record.objectiveCompletion')).toBe(1)
  })

  it('attaches only the request summary as the pqi comment', () => {
    const r = resultOf({
      planEvidence: { requestSummary: 'User asked for CRUD smoke' },
      tests: [{ ...judgedTest('T1', 3, 3, 3), evidence: { ...ev, objectiveEvidence: 'Targets the create flow.' } }],
    })
    const scores = flattenResultToDimensions(r, emptyPreScan(), noDisagreements)
    const pqi = scores.find(s => s.name === 'auditor.planner.pqi')
    expect(pqi?.comment).toBe('Request summary: User asked for CRUD smoke')
    expect(pqi?.comment).not.toMatch(/Objective evidence/)
  })

  it('emits flag-count values from the pre-scan', () => {
    const scan: PlannerPreScanResult = {
      testWithNoExpects: { matched: true, offenders: [{ testName: 'A', suite: 'S' }, { testName: 'B', suite: 'S' }] },
      outcomeStepMissingExpect: { matched: false, offenders: [] },
      weakExpect: { matched: true, locations: [{ testName: 'C', suite: 'S', stepIndex: 0, expect: 'page is visible' }] },
      signInPageCheck: { matched: false, locations: [] },
      duplicateTestNames: { matched: false, duplicates: [] },
      missingFixtureForRole: { matched: false, offenders: [] },
      splitIdentityFields: { matched: false, offenders: [] },
      requiresNothingProvides: { matched: false, offenders: [] },
    }
    const scores = flattenResultToDimensions(resultOf(), scan, noDisagreements)
    const get = (name: string) => scores.find(s => s.name === name)?.value
    expect(get('auditor.planner.flags.testWithNoExpectsCount')).toBe(2)
    expect(get('auditor.planner.flags.outcomeStepMissingExpectCount')).toBe(0)
    expect(get('auditor.planner.flags.weakExpectCount')).toBe(1)
  })

  it('slugifies test names for stable score-name shape', () => {
    const r = resultOf({ tests: [judgedTest('Admin can CREATE & view a record!', 3, 3, 3)] })
    const names = flattenResultToDimensions(r, emptyPreScan(), noDisagreements).map(s => s.name)
    expect(names).toContain('auditor.planner.tests.admin-can-create-view-a-record.oracleQuality')
  })

  it('uses test-{idx} fallback when slug is empty', () => {
    const r = resultOf({ tests: [judgedTest('!!!', 3, 3, 3)] })
    const names = flattenResultToDimensions(r, emptyPreScan(), noDisagreements).map(s => s.name)
    expect(names).toContain('auditor.planner.tests.test-0.oracleQuality')
  })
})

// ── capScores: the pre-scan's caps, applied in code ───────────────

type PlanTest = PlaywrightPlan['suites'][number]['tests'][number]

const checks: TypedAssertion[] = [{ kind: 'freeform', text: 'The record appears in the list' }]
const wholePageVisible: TypedAssertion = { kind: 'visible', target: 'the page body', value: true }

/** A plan test whose last step checks a real outcome, unless overridden. */
function planTest(name: string, overrides: Partial<PlanTest> = {}): PlanTest {
  return {
    name,
    file: `tests/${name.toLowerCase().replace(/\W+/g, '-')}.spec.ts`,
    steps: [{ perform: 'Click Save', expect: checks }],
    ...overrides,
  } as PlanTest
}

/** The real pre-scan over one suite of tests (or several suites). */
function scanOf(...suites: PlanTest[][]): PlannerPreScanResult {
  return scanPlannerPlan({
    plan: { overview: 'x', suites: suites.map((tests, i) => ({ name: `Suite ${i}`, tests })) } as PlaywrightPlan,
    context: {},
  })
}

/** A judge score for `name`, 3 on every dimension unless overridden. */
function scored(name: string, overrides: Partial<AuditPlannerTestResult> = {}): AuditPlannerTestResult {
  return {
    testName: name,
    evidence: { objectiveEvidence: 'o', representativeStep: 'step', strongestExpect: 'expect', faultCheck: 'Fault: x. "The record appears" would fail.' },
    objectiveCompletion: 3,
    oracleQuality: 3,
    stepExecutability: 3,
    ...overrides,
  }
}

const withTests = (...tests: AuditPlannerTestResult[]) => resultOf({ tests })
const scoresOf = (r: AuditPlannerResult) => r.tests.map(t => [t.testName, t.oracleQuality, t.stepExecutability])

describe('capScores — each capping flag', () => {
  it('testWithNoExpects sets oracleQuality to 0', () => {
    const scan = scanOf([planTest('No checks', { steps: [{ perform: 'Click Save', expect: [] }] })])
    expect(scan.testWithNoExpects.matched).toBe(true)
    expect(scoresOf(capScores(withTests(scored('No checks', { oracleQuality: 4 })), scan))).toEqual([['No checks', 0, 3]])
  })

  it('outcomeStepMissingExpect caps oracleQuality at 1', () => {
    const scan = scanOf([planTest('Ends unchecked', {
      steps: [{ perform: 'Open the form', expect: checks }, { perform: 'Click Save', expect: [] }],
    })])
    expect(scan.outcomeStepMissingExpect.matched).toBe(true)
    expect(scan.testWithNoExpects.matched).toBe(false)
    expect(scoresOf(capScores(withTests(scored('Ends unchecked', { oracleQuality: 4 })), scan))).toEqual([['Ends unchecked', 1, 3]])
  })

  it('weakExpect caps oracleQuality at 1', () => {
    const scan = scanOf([planTest('Page shows', { steps: [{ perform: 'Open the page', expect: [wholePageVisible] }] })])
    expect(scan.weakExpect.matched).toBe(true)
    expect(scoresOf(capScores(withTests(scored('Page shows')), scan))).toEqual([['Page shows', 1, 3]])
  })

  it('missingFixtureForRole caps stepExecutability at 1', () => {
    const scan = scanOf([planTest('Edit as editor', { role: 'editor' })])
    expect(scan.missingFixtureForRole.matched).toBe(true)
    expect(scoresOf(capScores(withTests(scored('Edit as editor', { stepExecutability: 4 })), scan))).toEqual([['Edit as editor', 3, 1]])
  })

  it('requiresNothingProvides caps stepExecutability at 1', () => {
    const scan = scanOf([planTest('Terminate', { stateRequires: ['employee:active'] } as Partial<PlanTest>)])
    expect(scan.requiresNothingProvides.matched).toBe(true)
    expect(scoresOf(capScores(withTests(scored('Terminate')), scan))).toEqual([['Terminate', 3, 1]])
  })
})

describe('capScores — what it leaves alone', () => {
  it('leaves a score already at or below its cap unchanged', () => {
    const scan = scanOf([
      planTest('Page shows', { steps: [{ perform: 'Open the page', expect: [wholePageVisible] }] }),
      planTest('Edit as editor', { role: 'editor' }),
    ])
    const result = withTests(scored('Page shows', { oracleQuality: 0 }), scored('Edit as editor', { stepExecutability: 1 }))
    expect(scoresOf(capScores(result, scan))).toEqual([['Page shows', 0, 3], ['Edit as editor', 3, 1]])
  })

  it('leaves tests with other names unchanged, while the fault-check cap still applies to them', () => {
    const scan = scanOf([
      planTest('Page shows', { steps: [{ perform: 'Open the page', expect: [wholePageVisible] }] }),
      planTest('Clean'),
      planTest('Misses its fault'),
    ])
    const result = withTests(
      scored('Page shows'),
      scored('Clean', { oracleQuality: 4, stepExecutability: 4 }),
      scored('Misses its fault', { evidence: { objectiveEvidence: 'o', representativeStep: 's', strongestExpect: 'e', faultCheck: 'none: the save is ignored' } }),
    )
    expect(scoresOf(capScores(result, scan))).toEqual([['Page shows', 1, 3], ['Clean', 4, 4], ['Misses its fault', 1, 3]])
  })

  it('duplicateTestNames and splitIdentityFields cap nothing', () => {
    const scan: PlannerPreScanResult = {
      ...emptyPreScan(),
      duplicateTestNames: { matched: true, duplicates: [{ name: 'Twin', suites: ['A', 'B'] }] },
      splitIdentityFields: { matched: true, offenders: [{ testName: 'Split', suite: 'A', pairs: [] }] },
    }
    const result = withTests(scored('Twin', { oracleQuality: 4, stepExecutability: 4 }), scored('Split', { oracleQuality: 4, stepExecutability: 4 }))
    expect(scoresOf(capScores(result, scan))).toEqual([['Twin', 4, 4], ['Split', 4, 4]])
  })

  it('leaves a missing or non-numeric score as it is, not NaN', () => {
    const scan = scanOf([planTest('No checks', { steps: [{ perform: 'Click Save', expect: [] }], role: 'editor' })])
    const result = withTests(scored('No checks', {
      oracleQuality: undefined as unknown as number,
      stepExecutability: 'high' as unknown as number,
    }))
    const [capped] = capScores(result, scan).tests
    expect(capped.oracleQuality).toBeUndefined()
    expect(capped.stepExecutability).toBe('high')
  })
})

describe('capScores — names and overlapping caps', () => {
  it('caps every scored test with an offender\'s name, in any suite', () => {
    const scan = scanOf([planTest('Twin', { steps: [{ perform: 'Open', expect: [wholePageVisible] }] })], [planTest('Twin')])
    const result = withTests(scored('Twin', { oracleQuality: 4 }), scored('Twin', { oracleQuality: 3 }))
    expect(scoresOf(capScores(result, scan))).toEqual([['Twin', 1, 3], ['Twin', 1, 3]])
  })

  it('gives a test with a pre-scan flag and a missed fault the lowest cap', () => {
    const scan = scanOf([planTest('Both', { role: 'editor' })])
    const result = withTests(scored('Both', {
      oracleQuality: 4,
      stepExecutability: 4,
      evidence: { objectiveEvidence: 'o', representativeStep: 's', strongestExpect: 'e', faultCheck: 'none: the save is ignored' },
    }))
    expect(scoresOf(capScores(result, scan))).toEqual([['Both', 1, 1]])
  })

  it('keeps 0 when testWithNoExpects and weakExpect both match: a later cap of 1 never raises it', () => {
    const scan = scanOf(
      [planTest('Twin', { steps: [{ perform: 'Click Save', expect: [] }] })],
      [planTest('Twin', { steps: [{ perform: 'Open', expect: [wholePageVisible] }] })],
    )
    expect(scan.testWithNoExpects.offenders.map(o => o.testName)).toEqual(['Twin'])
    expect(scan.weakExpect.locations.map(l => l.testName)).toEqual(['Twin'])
    expect(scoresOf(capScores(withTests(scored('Twin', { oracleQuality: 4 })), scan))).toEqual([['Twin', 0, 3]])
  })

  it('returns a new result and leaves the judge\'s answer as it was', () => {
    const scan = scanOf([planTest('No checks', { steps: [{ perform: 'Click Save', expect: [] }] })])
    const judged = withTests(scored('No checks'))
    capScores(judged, scan)
    expect(judged.tests[0].oracleQuality).toBe(3)
  })
})

// ── scoreDisagreements ─────────────────────────────────────────────

const caughtBy = (expect: string) => ({ objectiveEvidence: 'o', representativeStep: 's', strongestExpect: expect, faultCheck: `Fault: x. "${expect}" would fail.` })
const missed = { objectiveEvidence: 'o', representativeStep: 's', strongestExpect: 'e', faultCheck: 'none: the filter is ignored' }

describe('scoreDisagreements', () => {
  it('counts each kind once by name, even with two empty checks', () => {
    const scan = scanOf([
      planTest('Flagged but caught', {
        steps: [{ perform: 'Open', expect: [wholePageVisible] }, { perform: 'Filter', expect: [wholePageVisible] }],
      }),
      planTest('Missed but clean'),
    ])
    expect(scan.weakExpect.locations).toHaveLength(2)
    const result = withTests(
      scored('Flagged but caught', { evidence: caughtBy('the page body is visible') }),
      scored('Missed but clean', { evidence: missed }),
    )
    expect(scoreDisagreements(result, scan)).toEqual({
      flaggedButModelCatches: ['Flagged but caught'],
      modelMissesButNotFlagged: ['Missed but clean'],
    })
  })

  it('counts a test carrying two of the three flags once', () => {
    const scan = scanOf([planTest('Ends unchecked', {
      steps: [{ perform: 'Open', expect: [wholePageVisible] }, { perform: 'Click Save', expect: [] }],
    })])
    expect(scan.outcomeStepMissingExpect.matched && scan.weakExpect.matched).toBe(true)
    expect(scoreDisagreements(withTests(scored('Ends unchecked')), scan).flaggedButModelCatches).toEqual(['Ends unchecked'])
  })

  it('counts neither when both sides agree, or the faultCheck is missing', () => {
    const scan = scanOf([
      planTest('Flagged and missed', { steps: [{ perform: 'Open', expect: [wholePageVisible] }] }),
      planTest('Clean and caught'),
      planTest('Flagged, no faultCheck', { steps: [{ perform: 'Click Save', expect: [] }] }),
      planTest('Clean, no faultCheck'),
    ])
    const noFaultCheck = { objectiveEvidence: 'o', representativeStep: 's', strongestExpect: 'e' } as AuditPlannerTestResult['evidence']
    const result = withTests(
      scored('Flagged and missed', { evidence: missed }),
      scored('Clean and caught'),
      scored('Flagged, no faultCheck', { evidence: noFaultCheck }),
      scored('Clean, no faultCheck', { evidence: noFaultCheck }),
    )
    expect(scoreDisagreements(result, scan)).toEqual({ flaggedButModelCatches: [], modelMissesButNotFlagged: [] })
  })

  it('counts neither when the faultCheck is the prompt\'s "no description" answer or blank', () => {
    const scan = scanOf([
      planTest('Flagged, no description', { steps: [{ perform: 'Open', expect: [wholePageVisible] }] }),
      planTest('Flagged, blank', { steps: [{ perform: 'Open', expect: [wholePageVisible] }] }),
    ])
    const result = withTests(
      scored('Flagged, no description', { evidence: { objectiveEvidence: 'o', representativeStep: 's', strongestExpect: 'e', faultCheck: 'no description' } }),
      scored('Flagged, blank', { evidence: { objectiveEvidence: 'o', representativeStep: 's', strongestExpect: 'e', faultCheck: '  ' } }),
    )
    expect(scoreDisagreements(result, scan)).toEqual({ flaggedButModelCatches: [], modelMissesButNotFlagged: [] })
  })

  it('ignores flags that are not about checking the outcome', () => {
    const scan = scanOf([planTest('Edit as editor', { role: 'editor' })])
    expect(scoreDisagreements(withTests(scored('Edit as editor')), scan).flaggedButModelCatches).toEqual([])
  })

  it('gives the same answer before and after the caps', () => {
    const scan = scanOf([planTest('Page shows', { steps: [{ perform: 'Open', expect: [wholePageVisible] }] }), planTest('Clean')])
    const judged = withTests(scored('Page shows', { oracleQuality: 4 }), scored('Clean', { evidence: missed }))
    expect(scoreDisagreements(capScores(judged, scan), scan)).toEqual(scoreDisagreements(judged, scan))
  })

  it('reaches the trace as two flag counts', () => {
    const scores = flattenResultToDimensions(resultOf(), emptyPreScan(), {
      flaggedButModelCatches: ['A', 'B'],
      modelMissesButNotFlagged: ['C'],
    })
    const byName = new Map(scores.map(s => [s.name, s.value]))
    expect(byName.get('auditor.planner.flags.flaggedButModelCatchesCount')).toBe(2)
    expect(byName.get('auditor.planner.flags.modelMissesButNotFlaggedCount')).toBe(1)
  })
})
