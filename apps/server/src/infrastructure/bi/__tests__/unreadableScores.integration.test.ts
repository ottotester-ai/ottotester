/**
 * The metrics repository refuses a review score it can't save instead of
 * saving 0: it is the last layer before Mongo, behind the audit stages'
 * own check. Written through the real repository and read back, since the
 * point is what ends up stored.
 *
 * Skips when Mongo isn't reachable on the dev port; CI runs it.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-unreadable-scores-integration'
const TEST_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const { getBiConnection, disconnectBiDB } = await import('@server/db/biConnection.js')
const { getRunScoreModel } = await import('@server/db/biModels/RunScore.js')
const { getRunHealScoreModel } = await import('@server/db/biModels/RunHealScore.js')
const { getRunPlanScoreModel } = await import('@server/db/biModels/RunPlanScore.js')
const { getMetricsRepository, UnreadableScoreError } = await import('@server/infrastructure/bi/index.js')

const reachable = await probeBiMongo(TEST_BI_URI)
const WS = 'ws-unreadable'

afterAll(async () => {
  if (!reachable) return
  await getBiConnection().db!.dropDatabase()
  await disconnectBiDB()
})

beforeEach(async () => {
  if (!reachable) return
  await Promise.all([getRunScoreModel().deleteMany({}), getRunHealScoreModel().deleteMany({}), getRunPlanScoreModel().deleteMany({})])
})

const evidence = { actionPerformed: 'a', strongestAssertion: 'b', behaviorEvidence: 'c', flakeEvidence: 'd', locatorEvidence: 'e', maintainabilityEvidence: 'f' }
const antiPatterns = { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: false }
function scriptRow(testName: string, scores: Record<string, unknown>) {
  return { runId: 'run-1', workspaceId: WS, testName, evidence, behaviorCorrectness: 3, assertionQuality: 1, flakeResistance: 4, locatorStrategy: 4, maintainability: 3, tqi: 70, antiPatterns, schemaVersion: 2, ...scores } as never
}

describe.skipIf(!reachable)('saving a review with a score that cannot be saved', () => {
  it('skips that script review in a batch and saves the rest, a real 0 included', async () => {
    await getMetricsRepository().writeRunScores([
      scriptRow('nested', { behaviorCorrectness: undefined, assertionQuality: undefined }),
      scriptRow('valid', { behaviorCorrectness: 0 }),
    ])
    const rows = await getRunScoreModel().find({ workspaceId: WS }).lean()
    expect(rows.map(r => r.testName)).toEqual(['valid'])
    expect(rows[0]!.behaviorCorrectness).toBe(0)
  })

  it('refuses a single script review', async () => {
    await expect(getMetricsRepository().writeRunScore(scriptRow('one', { maintainability: 2.5 }))).rejects.toThrow(UnreadableScoreError)
    expect(await getRunScoreModel().countDocuments({ workspaceId: WS })).toBe(0)
  })

  it('refuses a repair review', async () => {
    const heal = {
      runId: 'run-1', workspaceId: WS, testName: 't', evidence: { failureContext: 'f', repairEvidence: 'r', intentEvidence: 'i', oracleEvidence: 'o', patchEvidence: 'p' },
      intentPreservation: 4, repairCorrectness: 4, oraclePreservation: null, patchMinimality: 4, hqi: 25,
      deltaFlags: { introducedEmptyAssertion: false, introducedUrlRegexOr: false, introducedSilentSkipGuard: false, introducedWholePageVisible: false, testRemovedOrSkipped: false, assertionCountDelta: 0, healedTestPassed: true },
      schemaVersion: 4,
    }
    await expect(getMetricsRepository().writeRunHealScore(heal as never)).rejects.toThrow(UnreadableScoreError)
    expect(await getRunHealScoreModel().countDocuments({ workspaceId: WS })).toBe(0)
  })

  const planWith = (bad: Record<string, unknown>) => ({
    runId: 'run-1', workspaceId: WS, evidence: { requestSummary: 'r' }, pqi: 70,
    tests: [
      { testName: 'ok', evidence: { representativeStep: 's', strongestExpect: 'e' }, objectiveCompletion: 3, oracleQuality: 3, stepExecutability: 3 },
      { testName: 'bad', evidence: { representativeStep: 's', strongestExpect: 'e' }, objectiveCompletion: 3, oracleQuality: 3, stepExecutability: 3, ...bad },
    ],
    flags: { testWithNoExpects: 0, outcomeStepMissingExpect: 0, weakExpect: 0, duplicateTestNames: 0, missingFixtureForRole: 0 },
    schemaVersion: 5,
  })

  it('refuses a whole plan review with one unreadable test row, since its PQI counts that row', async () => {
    await expect(getMetricsRepository().writeRunPlanScore(planWith({ oracleQuality: 'three' }) as never)).rejects.toThrow(UnreadableScoreError)
    expect(await getRunPlanScoreModel().countDocuments({ workspaceId: WS })).toBe(0)
  })

  it("refuses a plan review whose test has an unreadable or missing objective score, and saves a real 0", async () => {
    for (const objectiveCompletion of ['three', undefined, 2.5]) {
      await expect(getMetricsRepository().writeRunPlanScore(planWith({ objectiveCompletion }) as never)).rejects.toThrow(UnreadableScoreError)
    }
    expect(await getRunPlanScoreModel().countDocuments({ workspaceId: WS })).toBe(0)
    await getMetricsRepository().writeRunPlanScore(planWith({ objectiveCompletion: 0 }) as never)
    const row = await getRunPlanScoreModel().findOne({ workspaceId: WS }).lean()
    expect(row!.tests.map(t => t.objectiveCompletion)).toEqual([3, 0])
  })
})
