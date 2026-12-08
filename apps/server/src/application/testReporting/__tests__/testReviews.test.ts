/**
 * The rules behind a test's Plan and Script badge (`testReviews.ts`): the
 * color bands, the average that sets the color across every test of a
 * script, the failed-repair rule, when a review is still current, and that
 * a current badge carries its scores and no sentence. The reading
 * of the newest review is `findReviewsForTests`, tested against real Mongo.
 */
import { describe, expect, it } from 'vitest'
import { FIRST_TEST, averageTone, orderedRows, planBadge, scriptBadge, toneOf } from '../testReviews.js'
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

const NONE = (...ids: string[]) => ids.map(id => ({ id, score: null }))
const WRITTEN_IDS = ['assertionQuality', 'locatorStrategy', 'flakeResistance', 'maintainability']

describe('toneOf', () => {
  it('is green for 3 and 4, amber for 2, red for 0 and 1', () => {
    expect([0, 1, 2, 3, 4].map(toneOf)).toEqual(['poor', 'poor', 'fair', 'good', 'good'])
  })
})

describe('the Script badge', () => {
  it('lists every score in order, a missing one as null, with no sentence, while the code is the code it judged', () => {
    const badge = scriptBadge(written([['t', 1, 'Its only check passes on any page that loads.']]), CODE)
    expect(badge).toEqual({ tone: 'poor', kind: 'written', scores: [{ id: 'behaviorCorrectness', score: 1 }, ...NONE(...WRITTEN_IDS)] })
    expect(badge).not.toHaveProperty('tip')
  })

  it('is gray when the code changed since, and says why', () => {
    const changed = scriptBadge(written([['t', 4, 'Fine.']]), `${CODE}\n// edited`)
    expect(changed).toEqual({ tone: 'none', kind: 'written', tip: "Script changed since OttoTester's review. It is reviewed again when it is next written or repaired." })
  })

  it('shows a review saved before reviews had fingerprints like any other, with no sentence', () => {
    const older = written([['t', 3, 'Reads the total. More.']], undefined as never)
    for (const r of older.rows) delete (r as { scriptFingerprint?: string }).scriptFingerprint
    const badge = scriptBadge(older, CODE)
    expect(badge).toMatchObject({ tone: 'good', kind: 'written' })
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

  const repair = (deltaFlags: Record<string, unknown> | undefined): ScriptReviewGroup => ({
    source: 'repair', runId: 'run-2', createdAt: new Date(),
    rows: [{ testName: 't', intentPreservation: 4, patchMinimality: 3, oraclePreservation: 3, repairCorrectness: 4, scriptFingerprint: FP, deltaFlags, evidence: { oracleEvidence: 'Kept the check.' } }] as never,
  })

  it('is red for a repair that removed or skipped a test, or whose test still failed, whatever its average', () => {
    expect(scriptBadge(repair({ testRemovedOrSkipped: true }), CODE)).toEqual({
      tone: 'poor', kind: 'repair', failedRepair: 'The latest repair removed or skipped a test.',
      scores: [{ id: 'intentPreservation', score: 4 }, { id: 'patchMinimality', score: 3 }, { id: 'oraclePreservation', score: 3 }, { id: 'repairCorrectness', score: 4 }],
    })
    expect(scriptBadge(repair({ healedTestPassed: false }), CODE)).toMatchObject({ tone: 'poor', failedRepair: 'The test still failed after the latest repair.' })
  })

  it('takes the average for any other repair, a missing flag included', () => {
    expect(scriptBadge(repair({ healedTestPassed: true, testRemovedOrSkipped: false }), CODE)).toMatchObject({ tone: 'good' })
    const badge = scriptBadge(repair(undefined), CODE)
    expect(badge.tone).toBe('good')
    expect(badge).not.toHaveProperty('failedRepair')
  })
})

describe('the Plan badge', () => {
  const FPS = fingerprintTestSteps(STEPS)
  it('lists every score, the per-test objective missing on an older row, with no sentence', () => {
    const badge = planBadge(planRow(2, FPS, { faultCheck: 'If the order kept the old address, no check would fail.', strongestExpect: 'x' }), STEPS)
    expect(badge).toEqual({ tone: 'good', kind: 'plan', scores: [{ id: 'objectiveCompletion', score: null }, { id: 'oracleQuality', score: 2 }, { id: 'stepExecutability', score: 3 }] })
  })

  it('shows a review saved before reviews had fingerprints like any other, with no sentence', () => {
    const badge = planBadge(planRow(4, undefined, { strongestExpect: 'The total shows $27.00.' }), STEPS)
    expect(badge).toMatchObject({ tone: 'good', kind: 'plan' })
    expect(badge).not.toHaveProperty('tip')
  })

  it("is gray once the test's steps change", () => {
    const changed = [{ ...STEPS[0]!, perform: 'Open the cart' }]
    expect(planBadge(planRow(4, FPS, { strongestExpect: 'x' }), changed)).toMatchObject({ tone: 'none', kind: 'plan', tip: expect.stringContaining('Plan changed') })
  })

  it('takes its color from the average of its scores: 4, 1 and 1 is amber', () => {
    const plan = perTestPlanRow(4, 1)
    expect(planBadge({ ...plan, row: { ...plan.row, stepExecutability: 1 } }, STEPS)).toMatchObject({ tone: 'fair' })
  })
})

describe("the badge's average", () => {
  const row = (testName: string, s: Array<number | undefined>) => ({
    testName, behaviorCorrectness: s[0], assertionQuality: s[1], locatorStrategy: s[2], flakeResistance: s[3], maintainability: s[4],
    scriptFingerprint: FP, evidence: { behaviorEvidence: 'x' },
  })
  const group = (...rows: ReturnType<typeof row>[]): ScriptReviewGroup => ({ source: 'written', runId: 'r', createdAt: new Date(), rows: rows as never })

  it('averages every score of every test in a script, and gives the first test by name with the count', () => {
    const badge = scriptBadge(group({ ...row('two', [3, 0, 0, 0, 0]), testIndex: 0 } as never, { ...row('one', [1, 4, 4, 4, 4]), testIndex: 1 } as never), CODE, t => `<${t}>`)
    expect(badge).toMatchObject({ tone: 'fair', tests: 2, testName: '<two>' })
    expect(badge.scores!.map(s => s.score)).toEqual([3, 0, 0, 0, 0])
  })

  it('names no test and gives no count for a script with one test', () => {
    const badge = scriptBadge(group(row('t', [4, 4, 4, 4, 4])), CODE)
    expect(badge).not.toHaveProperty('tests')
    expect(badge).not.toHaveProperty('testName')
  })

  it('rounds a half up, counts a 0, and leaves out a missing score', () => {
    expect(averageTone([{ id: 'a', score: 3 }, { id: 'b', score: 2 }])).toBe('good')
    expect(averageTone([{ id: 'a', score: 2 }, { id: 'b', score: 1 }])).toBe('fair')
    expect(averageTone([{ id: 'a', score: 4 }, { id: 'b', score: 0 }, { id: 'c', score: 0 }])).toBe('poor')
    expect(averageTone([{ id: 'a', score: 4 }, { id: 'b', score: null }, { id: 'c', score: null }])).toBe('good')
    expect(scriptBadge(group(row('t', [4, 0, 0, 0, 0])), CODE)).toMatchObject({ tone: 'poor' })
  })

  it('treats a score that is not a number as missing', () => {
    const r = { ...row('t', [3, 3, 3, 3, 3]), maintainability: undefined, flakeResistance: Number.NaN }
    expect(scriptBadge(group(r as never), CODE).scores!.map(s => s.score)).toEqual([3, 3, 3, null, null])
  })

  it('is gray but current, with its scores to open, when no score is usable', () => {
    const badge = scriptBadge(group(row('t', [undefined, undefined, undefined, undefined, undefined])), CODE)
    expect(badge).toEqual({ tone: 'none', kind: 'written', scores: NONE('behaviorCorrectness', ...WRITTEN_IDS) })
  })

  it('has no scores on a gray badge whose code changed', () => {
    expect(scriptBadge(group(row('t', [4, 4, 4, 4, 4])), `${CODE}\n// edited`).scores).toBeUndefined()
  })

  it('never marks a score as setting the color', () => {
    const badge = scriptBadge(group(row('t', [2, 4, 4, 4, 4])), CODE)
    for (const s of badge.scores!) expect(Object.keys(s).sort()).toEqual(['id', 'score'])
  })
})

describe("a script's tests, in order", () => {
  const SCRIPT = "test('Zeta', async ({ page }) => {})\ntest('Alpha', async ({ page }) => {})\ntest('Mid', async ({ page }) => {})\n"
  const row = (testName: string, extra: Record<string, unknown> = {}) => ({ testName, behaviorCorrectness: 3, scriptFingerprint: fingerprintScriptSource(SCRIPT), evidence: {}, ...extra })
  const group = (...rows: ReturnType<typeof row>[]): ScriptReviewGroup => ({ source: 'written', runId: 'r', createdAt: new Date(), rows: rows as never })
  const names = (g: ScriptReviewGroup, code: string) => orderedRows(g, code).map(r => r.testName)

  it("uses each row's saved place when every row has one", () => {
    expect(names(group(row('Mid', { testIndex: 2 }), row('Zeta', { testIndex: 0 }), row('Alpha', { testIndex: 1 })), SCRIPT)).toEqual(['Zeta', 'Alpha', 'Mid'])
  })

  it('uses where each test sits in the code for older rows, while the code is unchanged', () => {
    expect(names(group(row('Mid'), row('Alpha'), row('Zeta')), SCRIPT)).toEqual(['Zeta', 'Alpha', 'Mid'])
  })

  it('falls back to test name once the code changed, the same on every read', () => {
    const edited = `${SCRIPT}// edited`
    expect(names(group(row('Mid'), row('Zeta'), row('Alpha')), edited)).toEqual(['Alpha', 'Mid', 'Zeta'])
    expect(names(group(row('Zeta'), row('Alpha'), row('Mid')), edited)).toEqual(['Alpha', 'Mid', 'Zeta'])
  })

  it("puts a test the code doesn't have after the rest, by name", () => {
    expect(names(group(row('Gone'), row('Mid'), row('Zeta')), SCRIPT)).toEqual(['Zeta', 'Mid', 'Gone'])
  })

  it("the badge shows the script's first test, whatever order the rows came in", () => {
    expect(scriptBadge(group(row('Mid', { testIndex: 2 }), row('Zeta', { testIndex: 0 })), SCRIPT)).toMatchObject({ tests: 2, testName: 'Zeta' })
  })

  it('has a fixed label for the first test when its name cannot be masked', () => {
    expect(FIRST_TEST).toBe('First test')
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

describe('faultCheckSaysNoneCatches', () => {
  it('reads only a fault check that starts with the word none', () => {
    expect(faultCheckSaysNoneCatches('none: the filter is ignored')).toBe(true)
    expect(faultCheckSaysNoneCatches('NONE: x')).toBe(true)
    expect(faultCheckSaysNoneCatches('  none')).toBe(true)
    for (const no of [undefined, '', '   ', 'nonetheless the total is checked', 'The total check fails.']) expect(faultCheckSaysNoneCatches(no)).toBe(false)
  })
})
