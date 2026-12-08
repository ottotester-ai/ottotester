/**
 * `findReviewsForTests` against real Mongo: which of a test's reviews is
 * the newest, through the real writes. Also the Tests page's Plan badge
 * and drawer (`reviewBadgesFor`, `reviewOf`) on plan rows read back from
 * it, both a row scored per test and an older one.
 *
 * Against a live database because the rule rests on what the writes do to
 * stored rows, which a mock can't show: `createdAt` is set on insert only,
 * so a review of the same run written again keeps its place, and the
 * fingerprints are set or unset by the writes' own field lists.
 *
 * Skips when Mongo isn't reachable on the dev port; CI runs it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

// The Tests page reads its tests, scripts and saved secrets from the main
// database; only the reviews come from the analytics database under test.
const pageTests = vi.hoisted(() => ['tc-newer', 'tc-older', 'tc-stale'].map(id => ({ _id: id, workspaceId: 'ws-reviews', variantId: 'var-reviews', name: 'Pay', mcpSteps: [] })))
vi.mock('@server/domain/testCases/caseRepository.js', () => ({
  testCaseRepo: {
    findAllByVariant: async () => pageTests,
    findById: async (id: string) => pageTests.find(t => t._id === id) ?? null,
  },
}))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({ findByTestCaseIds: async () => [] }))
vi.mock('@server/domain/credentials/index.js', async () => ({
  ...(await vi.importActual<typeof import('@server/domain/credentials/index.js')>('@server/domain/credentials/index.js')),
  getCredentialSecretValues: async () => [],
}))

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-reviews-for-tests-integration'
const TEST_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const { disconnectBiDB } = await import('@server/db/biConnection.js')
const { getRunScoreModel } = await import('@server/db/biModels/RunScore.js')
const { getRunHealScoreModel } = await import('@server/db/biModels/RunHealScore.js')
const { getRunPlanScoreModel } = await import('@server/db/biModels/RunPlanScore.js')
const { getMetricsRepository } = await import('@server/infrastructure/bi/index.js')
const { reviewBadgesFor, reviewOf } = await import('@server/application/testReporting/testReviews.js')

const mongoReachable = await probeBiMongo(TEST_BI_URI)

const WS = 'ws-reviews'
const VARIANT = 'var-reviews'
const scope = { workspaceId: WS, variantId: VARIANT }

function written(runId: string, testCaseId: string, testName: string, score: number, fp: string) {
  return {
    runId, ...scope, applicationId: 'app-reviews', testName, testCaseId, scriptFingerprint: fp,
    evidence: { actionPerformed: 'a', strongestAssertion: 'b', behaviorEvidence: `scored ${score}`, flakeEvidence: 'd', locatorEvidence: 'e', maintainabilityEvidence: 'f' },
    behaviorCorrectness: score, assertionQuality: 3, flakeResistance: 3, locatorStrategy: 3, maintainability: 3,
    tqi: 60,
    antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: false, cantFail: false, caughtCheck: false, signInPageCheck: false },
    schemaVersion: 2,
  }
}

function repair(runId: string, testCaseId: string, score: number, fp: string, testName = 'T') {
  return {
    runId, ...scope, applicationId: 'app-reviews', testName, testCaseId, scriptFingerprint: fp, sourceBeforeHeal: 'before',
    evidence: { failureContext: 'f', repairEvidence: 'r', intentEvidence: 'i', oracleEvidence: `oracle ${score}`, patchEvidence: 'p' },
    intentPreservation: 3, repairCorrectness: 3, oraclePreservation: score, patchMinimality: 3,
    hqi: 60,
    deltaFlags: {
      introducedEmptyAssertion: false, introducedUrlRegexOr: false, introducedSilentSkipGuard: false, introducedWholePageVisible: false, introducedCantFail: false, introducedCaughtCheck: false, introducedSignInPageCheck: false,
      testRemovedOrSkipped: false, assertionCountDelta: 0, healedTestPassed: true,
    },
    schemaVersion: 3,
  }
}

function plan(runId: string, rows: Array<{ testName: string; testCaseId?: string; stepsFingerprint?: string; oracleQuality: number }>, objectiveCompletion = 3) {
  return {
    runId, ...scope, applicationId: 'app-reviews',
    evidence: { requestSummary: 'summary' },
    pqi: 60,
    tests: rows.map(r => ({ ...r, objectiveCompletion, evidence: { objectiveEvidence: `objective of ${runId}`, representativeStep: 's', strongestExpect: 'e', faultCheck: 'f' }, stepExecutability: 3 })),
    flags: { testWithNoExpects: 0, outcomeStepMissingExpect: 0, weakExpect: 0, duplicateTestNames: 0, missingFixtureForRole: 0 },
    schemaVersion: 5,
  }
}

const wait = () => new Promise(r => setTimeout(r, 15))

/** A fixed save time, `n` minutes into a made-up day. */
const minute = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n))

/** Give every row of a run a fixed save time, so the order never rests on
 * how fast the writes ran. */
async function savedAt(model: { updateMany: (filter: object, update: object) => { exec: () => Promise<unknown> } }, runId: string, at: Date) {
  await model.updateMany({ workspaceId: WS, runId }, { $set: { createdAt: at } }).exec()
}

beforeAll(async () => {
  if (!mongoReachable) return
  await Promise.all([getRunScoreModel().deleteMany({ workspaceId: WS }), getRunHealScoreModel().deleteMany({ workspaceId: WS }), getRunPlanScoreModel().deleteMany({ workspaceId: WS })])
})

afterAll(async () => {
  if (!mongoReachable) return
  await Promise.all([getRunScoreModel().deleteMany({ workspaceId: WS }), getRunHealScoreModel().deleteMany({ workspaceId: WS }), getRunPlanScoreModel().deleteMany({ workspaceId: WS })])
  await disconnectBiDB()
})

describe.skipIf(!mongoReachable)('findReviewsForTests (real Mongo)', () => {
  it('takes a repair in a later run over the review of the script as written', async () => {
    const repo = getMetricsRepository()
    await repo.writeRunScores([written('run-a1', 'tc-a', 'T', 1, 'fp-1')])
    await wait()
    await repo.writeRunHealScore(repair('run-a2', 'tc-a', 3, 'fp-2'))
    const got = (await repo.findReviewsForTests({ ...scope, testCaseIds: ['tc-a'] })).get('tc-a')
    expect(got?.script?.source).toBe('repair')
    expect(got?.script?.runId).toBe('run-a2')
    expect(got?.script?.rows[0]?.scriptFingerprint).toBe('fp-2')
  })

  it('keeps a run\'s place when its review is written again, and keeps every block of the newest run', async () => {
    const repo = getMetricsRepository()
    await repo.writeRunScores([written('run-b1', 'tc-b', 'Block one', 1, 'fp-b'), written('run-b1', 'tc-b', 'Block two', 3, 'fp-b')])
    await wait()
    await repo.writeRunScores([written('run-b2', 'tc-b', 'Block one', 4, 'fp-b2')])
    await wait()
    // The first run reviewed again: it keeps its first write's time.
    await repo.writeRunScores([written('run-b1', 'tc-b', 'Block one', 2, 'fp-b')])
    const newest = (await repo.findReviewsForTests({ ...scope, testCaseIds: ['tc-b'] })).get('tc-b')?.script
    expect(newest?.runId).toBe('run-b2')

    await getRunScoreModel().deleteMany({ runId: 'run-b2' })
    const group = (await repo.findReviewsForTests({ ...scope, testCaseIds: ['tc-b'] })).get('tc-b')?.script
    expect(group?.runId).toBe('run-b1')
    expect(group?.rows.map(r => r.testName).sort()).toEqual(['Block one', 'Block two'])
  })

  it("keeps a script's tests in one fixed order: saved together by name, else by when each was saved", async () => {
    const repo = getMetricsRepository()
    await repo.writeRunScores([written('run-o1', 'tc-o', 'Zeta', 1, 'fp-o'), written('run-o1', 'tc-o', 'Alpha', 3, 'fp-o'), written('run-o1', 'tc-o', 'Mid', 2, 'fp-o')])
    await savedAt(getRunScoreModel(), 'run-o1', minute(5))
    const order = async () => (await repo.findReviewsForTests({ ...scope, testCaseIds: ['tc-o'] })).get('tc-o')?.script?.rows.map(r => r.testName)
    expect(await order()).toEqual(['Alpha', 'Mid', 'Zeta'])
    // Saved first, Zeta comes first whatever its name.
    await getRunScoreModel().updateMany({ workspaceId: WS, runId: 'run-o1', testName: 'Zeta' }, { $set: { createdAt: minute(4) } }).exec()
    expect(await order()).toEqual(['Zeta', 'Alpha', 'Mid'])
  })

  it('unsets a fingerprint a later write of the same run leaves out', async () => {
    const repo = getMetricsRepository()
    await repo.writeRunScores([written('run-c1', 'tc-c', 'T', 2, 'fp-c')])
    const { scriptFingerprint: _gone, ...without } = written('run-c1', 'tc-c', 'T', 2, 'fp-c')
    await repo.writeRunScores([without])
    const row = (await repo.findReviewsForTests({ ...scope, testCaseIds: ['tc-c'] })).get('tc-c')?.script?.rows[0]
    expect(row?.scriptFingerprint).toBeUndefined()
  })

  it("reads each test's newest plan row, and skips a row without a test", async () => {
    const repo = getMetricsRepository()
    await repo.writeRunPlanScore(plan('run-p1', [{ testName: 'P', testCaseId: 'tc-p', stepsFingerprint: 'sf-1', oracleQuality: 1 }]))
    await wait()
    await repo.writeRunPlanScore(plan('run-p2', [
      { testName: 'P', testCaseId: 'tc-p', stepsFingerprint: 'sf-2', oracleQuality: 3 },
      { testName: 'Shared name', oracleQuality: 0 },
    ], 2))
    const got = await repo.findReviewsForTests({ ...scope, testCaseIds: ['tc-p'] })
    expect(got.get('tc-p')?.plan?.runId).toBe('run-p2')
    expect(got.get('tc-p')?.plan?.row.stepsFingerprint).toBe('sf-2')
    // The test's own objective score and words come with its row.
    expect(got.get('tc-p')?.plan?.row.objectiveCompletion).toBe(2)
    expect(got.get('tc-p')?.plan?.row.evidence.objectiveEvidence).toBe('objective of run-p2')
    expect(got.get('tc-p')?.plan).not.toHaveProperty('wholePlan')
  })

  it("keeps each test's newest group whole, however uneven the tests' histories", async () => {
    const repo = getMetricsRepository()
    // One test reviewed once, long ago, in three blocks.
    await repo.writeRunScores([1, 2, 3].map(n => written('run-v1', 'tc-v', `Block ${n}`, n, 'fp-v')))
    await savedAt(getRunScoreModel(), 'run-v1', minute(0))
    // Another reviewed in many later runs. The newest is saved first, so
    // picking the last one saved would be wrong.
    for (let i = 0; i < 40; i++) {
      await repo.writeRunScores([written(`run-u${i}`, 'tc-u', 'T', 3, `fp-u${i}`)])
      await savedAt(getRunScoreModel(), `run-u${i}`, minute(i === 0 ? 100 : i))
    }
    const got = await repo.findReviewsForTests({ ...scope, testCaseIds: ['tc-u', 'tc-v'] })
    expect(got.get('tc-u')?.script?.runId).toBe('run-u0')
    expect(got.get('tc-v')?.script?.runId).toBe('run-v1')
    expect((got.get('tc-v')?.script?.rows as Array<{ behaviorCorrectness: number }>).map(r => r.behaviorCorrectness).sort()).toEqual([1, 2, 3])
  })

  describe('when two reviews were saved at the same moment', () => {
    // Each case saves the run that should lose first, so a read that kept
    // the order rows were saved in would pick it.
    it('takes the lowest run id among written reviews, with every block of that run', async () => {
      const repo = getMetricsRepository()
      await repo.writeRunScores([written('run-tw-b', 'tc-tw', 'Block one', 1, 'fp-tw-b'), written('run-tw-b', 'tc-tw', 'Block two', 1, 'fp-tw-b')])
      await repo.writeRunScores([written('run-tw-a', 'tc-tw', 'Block one', 4, 'fp-tw-a'), written('run-tw-a', 'tc-tw', 'Block two', 2, 'fp-tw-a')])
      await savedAt(getRunScoreModel(), 'run-tw-b', minute(10))
      await savedAt(getRunScoreModel(), 'run-tw-a', minute(10))
      const script = (await repo.findReviewsForTests({ ...scope, testCaseIds: ['tc-tw'] })).get('tc-tw')?.script
      expect(script?.source).toBe('written')
      expect(script?.runId).toBe('run-tw-a')
      expect((script?.rows as Array<{ testName: string; behaviorCorrectness: number }>).map(r => [r.testName, r.behaviorCorrectness]).sort()).toEqual([['Block one', 4], ['Block two', 2]])
    })

    it('takes the lowest run id among repairs, with every block of that run', async () => {
      const repo = getMetricsRepository()
      await repo.writeRunHealScore(repair('run-tr-b', 'tc-tr', 1, 'fp-tr-b', 'Block one'))
      await repo.writeRunHealScore(repair('run-tr-b', 'tc-tr', 1, 'fp-tr-b', 'Block two'))
      await repo.writeRunHealScore(repair('run-tr-a', 'tc-tr', 4, 'fp-tr-a', 'Block one'))
      await repo.writeRunHealScore(repair('run-tr-a', 'tc-tr', 2, 'fp-tr-a', 'Block two'))
      await savedAt(getRunHealScoreModel(), 'run-tr-b', minute(10))
      await savedAt(getRunHealScoreModel(), 'run-tr-a', minute(10))
      const script = (await repo.findReviewsForTests({ ...scope, testCaseIds: ['tc-tr'] })).get('tc-tr')?.script
      expect(script?.source).toBe('repair')
      expect(script?.runId).toBe('run-tr-a')
      expect((script?.rows as Array<{ testName: string; oraclePreservation: number }>).map(r => [r.testName, r.oraclePreservation]).sort()).toEqual([['Block one', 4], ['Block two', 2]])
    })

    it('takes the repair over a written review', async () => {
      const repo = getMetricsRepository()
      await repo.writeRunHealScore(repair('run-tx-b', 'tc-tx', 3, 'fp-tx-b'))
      await repo.writeRunScores([written('run-tx-a', 'tc-tx', 'T', 1, 'fp-tx-a')])
      await savedAt(getRunHealScoreModel(), 'run-tx-b', minute(10))
      await savedAt(getRunScoreModel(), 'run-tx-a', minute(10))
      const script = (await repo.findReviewsForTests({ ...scope, testCaseIds: ['tc-tx'] })).get('tc-tx')?.script
      expect(script?.source).toBe('repair')
      expect(script?.runId).toBe('run-tx-b')
    })

    it('takes the lowest run id among plans', async () => {
      const repo = getMetricsRepository()
      await repo.writeRunPlanScore(plan('run-tp-b', [{ testName: 'P', testCaseId: 'tc-tp', stepsFingerprint: 'sf-tp-b', oracleQuality: 1 }]))
      await repo.writeRunPlanScore(plan('run-tp-a', [{ testName: 'P', testCaseId: 'tc-tp', stepsFingerprint: 'sf-tp-a', oracleQuality: 4 }]))
      await savedAt(getRunPlanScoreModel(), 'run-tp-b', minute(10))
      await savedAt(getRunPlanScoreModel(), 'run-tp-a', minute(10))
      const p = (await repo.findReviewsForTests({ ...scope, testCaseIds: ['tc-tp'] })).get('tc-tp')?.plan
      expect(p?.runId).toBe('run-tp-a')
      expect(p?.row).toMatchObject({ stepsFingerprint: 'sf-tp-a', oracleQuality: 4 })
    })

    it("takes a test's first entry when one plan lists it twice", async () => {
      const repo = getMetricsRepository()
      await repo.writeRunPlanScore(plan('run-ti', [
        { testName: 'P', testCaseId: 'tc-ti', stepsFingerprint: 'sf-first', oracleQuality: 2 },
        { testName: 'P again', testCaseId: 'tc-ti', stepsFingerprint: 'sf-second', oracleQuality: 4 },
      ]))
      const aggregate = vi.spyOn(getRunPlanScoreModel(), 'aggregate')
      const p = (await repo.findReviewsForTests({ ...scope, testCaseIds: ['tc-ti'] })).get('tc-ti')?.plan
      expect(p?.row).toMatchObject({ testName: 'P', stepsFingerprint: 'sf-first', oracleQuality: 2 })
      // Mongo may hand back one plan's entries in their saved order even with
      // no sort on it, so the read is also checked to sort by entry position.
      const pipeline = aggregate.mock.calls[0]![0] as unknown[]
      aggregate.mockRestore()
      expect(pipeline).toContainEqual({ $unwind: { path: '$tests', includeArrayIndex: 'testIndex' } })
      expect(pipeline).toContainEqual({ $sort: { createdAt: -1, runId: 1, testIndex: 1 } })
    })
  })

  it('reads nothing from another workspace', async () => {
    const got = await getMetricsRepository().findReviewsForTests({ workspaceId: 'ws-other', variantId: VARIANT, testCaseIds: ['tc-a', 'tc-p'] })
    expect(got.size).toBe(0)
  })
})

describe.skipIf(!mongoReachable)("the Tests page's Plan badge and drawer on saved rows (real Mongo)", () => {
  beforeAll(async () => {
    if (!mongoReachable) return
    // Scored per test: objective 0 sets the color, though checks scored 4.
    await getMetricsRepository().writeRunPlanScore({
      ...plan('run-newer', [{ testName: 'Pay', testCaseId: 'tc-newer', oracleQuality: 4 }], 0),
      tests: [{
        testName: 'Pay', testCaseId: 'tc-newer', objectiveCompletion: 0, oracleQuality: 4, stepExecutability: 3,
        evidence: { objectiveEvidence: 'Checks a report nobody asked for. More.', representativeStep: 's', strongestExpect: 'The total shows', faultCheck: 'If the total is wrong, "The total shows" would fail.' },
      }],
    })
    // Scored per test, but the test's steps changed since.
    await getMetricsRepository().writeRunPlanScore({
      ...plan('run-stale', [{ testName: 'Pay', testCaseId: 'tc-stale', oracleQuality: 4 }], 0),
      tests: [{
        testName: 'Pay', testCaseId: 'tc-stale', stepsFingerprint: 'steps-before-the-edit', objectiveCompletion: 1, oracleQuality: 4, stepExecutability: 3,
        evidence: { objectiveEvidence: 'Off target.', representativeStep: 's', strongestExpect: 'e', faultCheck: 'f' },
      }],
    })
    // Saved before the objective was per test: one plan-wide score and words.
    await getRunPlanScoreModel().collection.insertOne({
      _id: 'run-older' as never, runId: 'run-older', ...scope, applicationId: 'app-reviews',
      evidence: { requestSummary: 'summary', objectiveEvidence: 'The plan covers most of it.' },
      objectiveCompletion: 4, pqi: 60,
      tests: [{ testName: 'Pay', testCaseId: 'tc-older', oracleQuality: 1, stepExecutability: 3, evidence: { representativeStep: 's', strongestExpect: 'The list is visible' } }],
      flags: { testWithNoExpects: 0, outcomeStepMissingExpect: 0, weakExpect: 0, duplicateTestNames: 0, missingFixtureForRole: 0 },
      schemaVersion: 4, createdAt: new Date(),
    })
  })

  const scoresOf = (scores: Array<{ id: string; score: number | null }> | undefined) => scores?.map(s => [s.id, s.score])

  it("colors a per-test row's badge from the average of its three scores, 0 included", async () => {
    const badge = (await reviewBadgesFor(WS, VARIANT))['tc-newer']!.plan
    // (0 + 4 + 3) / 3 is 2.3, which rounds to 2.
    expect(badge).toMatchObject({ tone: 'fair', kind: 'plan' })
    expect(scoresOf(badge.scores)).toEqual([['objectiveCompletion', 0], ['oracleQuality', 4], ['stepExecutability', 3]])
  })

  it("lists all three scores in a per-test row's drawer, each with its words, none singled out", async () => {
    const detail = await reviewOf(WS, 'tc-newer', 'plan')
    expect(detail).not.toHaveProperty('score')
    const [block] = detail!.blocks
    expect(block).not.toHaveProperty('score')
    expect(block!.scores.map(s => [s.id, s.score, s.fields])).toEqual([
      ['objectiveCompletion', 0, { objectiveEvidence: 'Checks a report nobody asked for. More.' }],
      ['oracleQuality', 4, { strongestExpect: 'The total shows', faultCheck: 'If the total is wrong, "The total shows" would fail.' }],
      ['stepExecutability', 3, { representativeStep: 's' }],
    ])
    expect(JSON.stringify(detail)).not.toMatch(/whole plan|setsColour/i)
  })

  it("shows an out-of-date per-test review's drawer as out of date, with its scores", async () => {
    expect((await reviewBadgesFor(WS, VARIANT))['tc-stale']!.plan).toMatchObject({ tone: 'none', kind: 'plan' })
    const detail = await reviewOf(WS, 'tc-stale', 'plan')
    expect(detail).toMatchObject({ current: false })
    expect(detail!.blocks[0]!.scores.find(s => s.id === 'objectiveCompletion')?.score).toBe(1)
  })

  it("lists an older row's plan-wide objective as not scored for the test, and averages the other two", async () => {
    const badge = (await reviewBadgesFor(WS, VARIANT))['tc-older']!.plan
    // (1 + 3) / 2 is 2.
    expect(badge).toMatchObject({ tone: 'fair', kind: 'plan' })
    expect(scoresOf(badge.scores)).toEqual([['objectiveCompletion', null], ['oracleQuality', 1], ['stepExecutability', 3]])

    const detail = await reviewOf(WS, 'tc-older', 'plan')
    expect(detail!.blocks[0]!.scores.map(s => [s.id, s.score])).toEqual([['objectiveCompletion', null], ['oracleQuality', 1], ['stepExecutability', 3]])
    // The plan-wide score and words don't reach the Tests page at all.
    expect(JSON.stringify(detail)).not.toContain('The plan covers most of it.')
    expect(JSON.stringify(badge)).not.toContain('The plan covers most of it.')
    expect(JSON.stringify(detail)).not.toMatch(/whole plan/i)
  })
})
