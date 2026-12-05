/**
 * The rules behind a test's Plan and Script badge (`testReviews.ts`): the
 * color bands, when a review is still current, which block a script with
 * several test blocks shows, and that a current badge carries its scores
 * and no sentence. The reading
 * of the newest review is `findReviewsForTests`, tested against real Mongo.
 */
import { describe, expect, it } from 'vitest'
import { planBadge, scriptBadge, toneOf } from '../testReviews.js'
import { fingerprintScriptSource } from '@server/domain/testScripts/scriptFingerprint.js'
import { fingerprintTestSteps } from '@server/domain/testCases/stepsFingerprint.js'
import { faultCheckSaysNoneCatches, reviewedTestOf } from '@server/application/agents/auditor/stages/planner.js'
import type { PlanReviewRow, ScriptReviewGroup } from '@server/infrastructure/bi/index.js'

const CODE = "test('t', async ({ page }) => { await expect(page.locator('body')).toBeVisible() })"
const FP = fingerprintScriptSource(CODE)

function written(scores: Array<[testName: string, score: number, evidence: string]>, fp = FP): ScriptReviewGroup {
  return {
    source: 'written', runId: 'run-1', createdAt: new Date('2026-11-29T10:00:00Z'),
    rows: scores.map(([testName, score, behaviorEvidence]) => ({ testName, behaviorCorrectness: score, scriptFingerprint: fp, evidence: { behaviorEvidence } })) as never,
  }
}

const STEPS = [{ perform: 'Open checkout', expect: [{ kind: 'visible', target: 'the order total', value: true }] }]

/** A plan row saved before "Covers test objective" was scored per test. */
function planRow(oracleQuality: number, stepsFingerprint: string | undefined, evidence: { faultCheck?: string; strongestExpect: string }): PlanReviewRow {
  return { runId: 'run-p', createdAt: new Date(), row: { testName: 'T', oracleQuality, stepExecutability: 3, stepsFingerprint, evidence: { representativeStep: 's', ...evidence } } as never }
}

/** A plan row that scored "Covers test objective" for this test. */
function perTestPlanRow(objectiveCompletion: number, oracleQuality: number, objectiveEvidence?: string): PlanReviewRow {
  const plan = planRow(oracleQuality, undefined, { faultCheck: 'If the total is wrong, "The total shows" would fail.', strongestExpect: 'x' })
  return { ...plan, row: { ...plan.row, objectiveCompletion, evidence: { ...plan.row.evidence, ...(objectiveEvidence ? { objectiveEvidence } : {}) } } }
}

describe('toneOf', () => {
  it('is green for 3 and 4, amber for 2, red for 0 and 1', () => {
    expect([0, 1, 2, 3, 4].map(toneOf)).toEqual(['poor', 'poor', 'fair', 'good', 'good'])
  })
})

describe('the Script badge', () => {
  it('shows the score and the scores, with no sentence, while the code is the code it judged', () => {
    const badge = scriptBadge(written([['t', 1, 'Its only check passes on any page that loads.']]), CODE)
    expect(badge).toEqual({ tone: 'poor', score: 1, kind: 'written', scores: [{ id: 'behaviorCorrectness', score: 1, setsColour: true }], blocks: 1 })
    expect(badge).not.toHaveProperty('tip')
  })

  it('takes the lowest score of a script with several test blocks', () => {
    expect(scriptBadge(written([['one', 4, 'Fine.'], ['two', 2, 'Weak check.']]), CODE)).toMatchObject({ tone: 'fair', score: 2, blocks: 2 })
  })

  it('is gray when the code changed since, and says why', () => {
    const changed = scriptBadge(written([['t', 4, 'Fine.']]), `${CODE}\n// edited`)
    expect(changed).toEqual({ tone: 'none', kind: 'written', tip: "Script changed since OttoTester's review. It is reviewed again when it is next written or repaired." })
  })

  it('shows a review saved before reviews had fingerprints like any other, with no sentence', () => {
    const older = written([['t', 3, 'Reads the total. More.']], undefined as never)
    for (const r of older.rows) delete (r as { scriptFingerprint?: string }).scriptFingerprint
    const badge = scriptBadge(older, CODE)
    expect(badge).toMatchObject({ tone: 'good', score: 3, kind: 'written' })
    expect(badge).not.toHaveProperty('tip')
  })

  it('is gray when one block has no fingerprint and another no longer matches', () => {
    const mixed = written([['one', 4, 'Fine.'], ['two', 1, 'Weak.']], 'fp-of-old-code')
    delete (mixed.rows[0] as { scriptFingerprint?: string }).scriptFingerprint
    expect(scriptBadge(mixed, CODE)).toMatchObject({ tone: 'none', kind: 'written' })
  })

  it('is gray with nothing to open when there is no review, or no script', () => {
    expect(scriptBadge(undefined, CODE)).toEqual({ tone: 'none', tip: 'Script not reviewed yet. OttoTester reviews a script when it writes or repairs it.' })
    expect(scriptBadge(undefined, undefined).kind).toBeUndefined()
  })

  it("scores a repair by Checks not weakened and says it is a repair, with no sentence, even when a rule capped it", () => {
    const group: ScriptReviewGroup = {
      source: 'repair', runId: 'run-2', createdAt: new Date(),
      rows: [{ testName: 't', oraclePreservation: 1, scriptFingerprint: FP, deltaFlags: { testRemovedOrSkipped: true }, evidence: { oracleEvidence: 'The repair removed the check.' } }] as never,
    }
    const badge = scriptBadge(group, CODE)
    expect(badge).toEqual({ tone: 'poor', score: 1, kind: 'repair', scores: [{ id: 'oraclePreservation', score: 1, setsColour: true }], blocks: 1 })
  })
})

describe('the Plan badge', () => {
  const FPS = fingerprintTestSteps(STEPS)
  it('shows the score and the scores, with no sentence', () => {
    const badge = planBadge(planRow(2, FPS, { faultCheck: 'If the order kept the old address, no check would fail.', strongestExpect: 'x' }), STEPS)
    expect(badge).toEqual({ tone: 'fair', score: 2, kind: 'plan', scores: [{ id: 'oracleQuality', score: 2, setsColour: true }, { id: 'stepExecutability', score: 3 }] })
  })

  it('shows a review saved before reviews had fingerprints like any other, with no sentence', () => {
    const badge = planBadge(planRow(4, undefined, { strongestExpect: 'The total shows $27.00.' }), STEPS)
    expect(badge).toMatchObject({ tone: 'good', score: 4, kind: 'plan' })
    expect(badge).not.toHaveProperty('tip')
  })

  it("is gray once the test's steps change", () => {
    const changed = [{ ...STEPS[0]!, perform: 'Open the cart' }]
    expect(planBadge(planRow(4, FPS, { strongestExpect: 'x' }), changed)).toMatchObject({ tone: 'none', kind: 'plan', tip: expect.stringContaining('Plan changed') })
  })

  it("takes its color from the test's own objective score when the row has one, 0 included", () => {
    expect(planBadge(perTestPlanRow(1, 4, 'Checks a report the app does not have.'), STEPS)).toMatchObject({ tone: 'poor', score: 1 })
    expect(planBadge(perTestPlanRow(0, 4, 'Off target.'), STEPS)).toMatchObject({ tone: 'poor', score: 0 })
    expect(planBadge(perTestPlanRow(4, 0, 'On target.'), STEPS)).toMatchObject({ tone: 'good', score: 4 })
  })
})

describe('fingerprintTestSteps', () => {
  it('is the same for the same steps whatever their key order, ids and bookkeeping', () => {
    const fromMongo = [{ _id: 'abc', expect: [{ value: true, target: 'the order total', kind: 'visible', generationContext: { at: 1 } }], perform: 'Open checkout' }]
    const asDocument = [{ toObject: () => fromMongo[0] }] as never
    expect(fingerprintTestSteps(fromMongo)).toBe(fingerprintTestSteps(STEPS))
    expect(fingerprintTestSteps(asDocument)).toBe(fingerprintTestSteps(STEPS))
    expect(fingerprintTestSteps([{ ...STEPS[0]!, perform: 'Open cart' }])).not.toBe(fingerprintTestSteps(STEPS))
  })
})

describe('reviewedTestOf', () => {
  it("stamps a plan review's row with the one saved test of that name, and nothing when two or none share it", () => {
    const saved = [{ _id: 'tc-1', name: 'Pay', mcpSteps: STEPS }, { _id: 'tc-2', name: 'Twice' }, { _id: 'tc-3', name: 'Twice' }]
    expect(reviewedTestOf('Pay', saved)).toEqual({ testCaseId: 'tc-1', stepsFingerprint: fingerprintTestSteps(STEPS) })
    expect(reviewedTestOf('Twice', saved)).toEqual({})
    expect(reviewedTestOf('Missing', saved)).toEqual({})
  })
})

describe("the badge's scores", () => {
  const row = (testName: string, s: [number, number, number, number, number], behaviorEvidence: string) => ({
    testName, behaviorCorrectness: s[0], assertionQuality: s[1], locatorStrategy: s[2], flakeResistance: s[3], maintainability: s[4],
    scriptFingerprint: FP, evidence: { behaviorEvidence },
  })
  const group = (...rows: ReturnType<typeof row>[]): ScriptReviewGroup => ({ source: 'written', runId: 'r', createdAt: new Date(), rows: rows as never })
  const ids = (b: ReturnType<typeof scriptBadge>) => b.scores?.map(s => [s.id, s.score])

  it('takes every score from the one block with the lowest color score', () => {
    // Block two is lowest on Covers test objective, block one on everything else.
    const badge = scriptBadge(group(row('two', [3, 0, 0, 0, 0], 'Two is fine.'), row('one', [1, 4, 4, 4, 4], 'One is weak.')), CODE)
    expect(badge).not.toHaveProperty('tip')
    expect(ids(badge)).toEqual([['behaviorCorrectness', 1], ['assertionQuality', 4], ['locatorStrategy', 4], ['flakeResistance', 4], ['maintainability', 4]])
    expect(badge.blocks).toBe(2)
    expect(badge.scores!.filter(s => s.setsColour).map(s => s.id)).toEqual(['behaviorCorrectness'])
  })

  it('takes the first block on a tie of color scores', () => {
    const badge = scriptBadge(group(row('one', [2, 3, 3, 3, 3], 'First.'), row('two', [2, 1, 1, 1, 1], 'Second.')), CODE)
    expect(ids(badge)![1]).toEqual(['assertionQuality', 3])
  })

  it('stays green when another score is 0, since only one score sets the color', () => {
    expect(scriptBadge(group(row('t', [4, 0, 0, 0, 0], 'Fine.')), CODE)).toMatchObject({ tone: 'good', score: 4 })
  })

  it('leaves out a score that is missing or not a number', () => {
    const r = { ...row('t', [3, 3, 3, 3, 3], 'Fine.'), maintainability: undefined, flakeResistance: Number.NaN }
    expect(ids(scriptBadge(group(r as never), CODE))).toEqual([['behaviorCorrectness', 3], ['assertionQuality', 3], ['locatorStrategy', 3]])
  })

  it('has no scores on a gray badge', () => {
    expect(scriptBadge(group(row('t', [4, 4, 4, 4, 4], 'Fine.')), `${CODE}\n// edited`).scores).toBeUndefined()
  })

  it("lists a plan's three scores when the test has its own objective score, and only its two others on an older row", () => {
    const newer = planBadge(perTestPlanRow(3, 2), STEPS)
    expect(ids(newer)).toEqual([['objectiveCompletion', 3], ['oracleQuality', 2], ['stepExecutability', 3]])
    expect(newer.scores!.filter(s => s.setsColour).map(s => s.id)).toEqual(['objectiveCompletion'])
    const older = planBadge(planRow(2, undefined, { strongestExpect: 'x' }), STEPS)
    expect(ids(older)).toEqual([['oracleQuality', 2], ['stepExecutability', 3]])
    expect(older.scores!.filter(s => s.setsColour).map(s => s.id)).toEqual(['oracleQuality'])
  })
})

describe('faultCheckSaysNoneCatches', () => {
  it('reads only a fault check that starts with the word none', () => {
    expect(faultCheckSaysNoneCatches('none: the filter is ignored')).toBe(true)
    expect(faultCheckSaysNoneCatches('NONE: x')).toBe(true)
    expect(faultCheckSaysNoneCatches('  none')).toBe(true)
    for (const no of [undefined, '', '   ', 'nonetheless the total is checked', 'The total check fails.']) expect(faultCheckSaysNoneCatches(no)).toBe(false)
  })
})

describe('the score marked as setting the color', () => {
  it("is the badge's own score for every kind of review", () => {
    const plan = planBadge(perTestPlanRow(1, 4), STEPS)
    const olderPlan = planBadge(planRow(1, undefined, { strongestExpect: 'x' }), STEPS)
    const written = scriptBadge({ source: 'written', runId: 'r', createdAt: new Date(), rows: [{ testName: 't', behaviorCorrectness: 2, assertionQuality: 4, locatorStrategy: 4, flakeResistance: 4, maintainability: 4, scriptFingerprint: FP, evidence: { behaviorEvidence: 'x' } }] as never }, CODE)
    const repair = scriptBadge({ source: 'repair', runId: 'r', createdAt: new Date(), rows: [{ testName: 't', intentPreservation: 4, patchMinimality: 4, oraclePreservation: 1, repairCorrectness: 4, scriptFingerprint: FP, evidence: { oracleEvidence: 'x' } }] as never }, CODE)
    for (const badge of [plan, olderPlan, written, repair]) {
      const marked = badge.scores!.filter(s => s.setsColour)
      expect(marked).toHaveLength(1)
      expect(marked[0]!.score).toBe(badge.score)
    }
  })
})
