/**
 * A score row saved before a flag existed reads that flag as false.
 *
 * The score reads use `.lean()`, which returns the stored document as it
 * is and skips the schema's defaults. A mocked model cannot show that, so
 * this test stores an old-shaped row straight into the collection, with
 * no schema in the way, and reads it back through the real repository
 * and the quality reports.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

// The reports look up workspace, app and variant names in the main
// database. Those names are not what this test checks, so the lookups
// return nothing and the row's scope falls back to its ids.
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({ findManyByIds: async () => [] }))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({ findManyByIds: async () => [] }))
vi.mock('@server/domain/variants/variantRepository.js', () => ({ findManyByIds: async () => [] }))
vi.mock('@server/domain/orgs/orgRepository.js', () => ({ getOrgsByIdsIncludingDeleted: async () => [] }))

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-score-flag-defaults-integration'
const TEST_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const { disconnectBiDB } = await import('@server/db/biConnection.js')
const { getRunScoreModel } = await import('@server/db/biModels/RunScore.js')
const { getRunHealScoreModel } = await import('@server/db/biModels/RunHealScore.js')
const { getMetricsRepository } = await import('@server/infrastructure/bi/index.js')
const { getTestQualityReport, getHealQualityReport } = await import('@server/application/bi/qualityReports.js')
const { testQualityReportToCsv } = await import('@server/application/bi/qualityReportsCsv.js')

const mongoReachable = await probeBiMongo(TEST_BI_URI)

const RUN_ID = 'run-score-flag-defaults'
// A day ago: the quality reports show only the last 30 days by default,
// so a fixed date would drop out of them as the calendar moves on.
const createdAt = new Date(Date.now() - 24 * 60 * 60 * 1000)

afterAll(async () => {
  if (!mongoReachable) return
  await getRunScoreModel().deleteMany({ runId: RUN_ID })
  await getRunHealScoreModel().deleteMany({ runId: RUN_ID })
  await disconnectBiDB()
})

describe.skipIf(!mongoReachable)('a score row saved without the whole-page flag', () => {
  it('reads it as false through the repository and the Test quality report', async () => {
    // Stored the way rows were before the flag: three flags, no fourth.
    await getRunScoreModel().collection.insertOne({
      _id: 'old-run-score' as never,
      runId: RUN_ID,
      workspaceId: 'ws-old',
      testName: 'Old test',
      evidence: {
        actionPerformed: 'a', strongestAssertion: 'b', behaviorEvidence: 'c',
        flakeEvidence: 'd', locatorEvidence: 'e', maintainabilityEvidence: 'f',
      },
      behaviorCorrectness: 3, assertionQuality: 3, flakeResistance: 3, locatorStrategy: 3, maintainability: 3,
      tqi: 60,
      antiPatterns: { emptyAssertion: false, urlRegexOr: true, silentSkipGuard: false },
      schemaVersion: 2,
      createdAt,
    })
    const repo = getMetricsRepository()

    const [byRun] = await repo.findRunScoresByRunId(RUN_ID)
    expect(byRun.antiPatterns).toEqual({ emptyAssertion: false, urlRegexOr: true, silentSkipGuard: false, wholePageVisible: false, cantFail: false, caughtCheck: false, signInPageCheck: false, yesNoCheck: false })
    const [byFilter] = await repo.findRunScores({ workspaceId: 'ws-old' })
    expect(byFilter.antiPatterns.wholePageVisible).toBe(false)

    const report = await getTestQualityReport({ workspaceId: 'ws-old' })
    expect(report.rows.find(r => r.runId === RUN_ID)?.antiPatterns.wholePageVisible).toBe(false)

    // The stored row itself is untouched: no migration.
    const stored = await getRunScoreModel().collection.findOne({ _id: 'old-run-score' as never })
    expect(stored?.antiPatterns).not.toHaveProperty('wholePageVisible')
  })

  it('reads the heal flag as false through the repository and the Heal quality report', async () => {
    await getRunHealScoreModel().collection.insertOne({
      _id: 'old-run-heal-score' as never,
      runId: RUN_ID,
      workspaceId: 'ws-old',
      testName: 'Old heal',
      evidence: { failureContext: 'a', repairEvidence: 'b', intentEvidence: 'c', oracleEvidence: 'd', patchEvidence: 'e' },
      intentPreservation: 3, repairCorrectness: 3, oraclePreservation: 3, patchMinimality: 3,
      hqi: 60,
      deltaFlags: {
        introducedEmptyAssertion: false, introducedUrlRegexOr: false, introducedSilentSkipGuard: true,
        testRemovedOrSkipped: false, assertionCountDelta: 0, healedTestPassed: true,
      },
      schemaVersion: 2,
      createdAt,
    })
    const repo = getMetricsRepository()

    const [byRun] = await repo.findRunHealScoresByRunId(RUN_ID)
    expect(byRun.deltaFlags.introducedWholePageVisible).toBe(false)
    expect(byRun.deltaFlags.introducedSilentSkipGuard).toBe(true)
    const [byFilter] = await repo.findRunHealScores({ workspaceId: 'ws-old' })
    expect(byFilter.deltaFlags.introducedWholePageVisible).toBe(false)

    const report = await getHealQualityReport({ workspaceId: 'ws-old' })
    expect(report.rows.find(r => r.runId === RUN_ID)?.deltaFlags.introducedWholePageVisible).toBe(false)
  })

  it('keeps a stored true as true', async () => {
    await getRunScoreModel().collection.insertOne({
      _id: 'new-run-score' as never,
      runId: RUN_ID,
      workspaceId: 'ws-new',
      testName: 'New test',
      evidence: {
        actionPerformed: 'a', strongestAssertion: 'b', behaviorEvidence: 'c',
        flakeEvidence: 'd', locatorEvidence: 'e', maintainabilityEvidence: 'f',
      },
      behaviorCorrectness: 3, assertionQuality: 1, flakeResistance: 3, locatorStrategy: 3, maintainability: 3,
      tqi: 50,
      antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: true },
      schemaVersion: 2,
      createdAt,
    })
    const [row] = await getMetricsRepository().findRunScores({ workspaceId: 'ws-new' })
    expect(row.antiPatterns.wholePageVisible).toBe(true)
  })
})

describe.skipIf(!mongoReachable)('the flags for a check that cannot fail, a caught failure and the sign-in page', () => {
  const evidence = {
    actionPerformed: 'a', strongestAssertion: 'b', behaviorEvidence: 'c',
    flakeEvidence: 'd', locatorEvidence: 'e', maintainabilityEvidence: 'f',
  }

  it('reads them as false on a row saved with the whole-page flag and without them', async () => {
    await getRunScoreModel().collection.insertOne({
      _id: 'whole-page-era-score' as never,
      runId: RUN_ID,
      workspaceId: 'ws-whole-page-era',
      testName: 'Whole-page era test',
      evidence,
      behaviorCorrectness: 3, assertionQuality: 3, flakeResistance: 3, locatorStrategy: 3, maintainability: 3,
      tqi: 60,
      antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: true },
      schemaVersion: 2,
      createdAt,
    })
    const [row] = await getMetricsRepository().findRunScores({ workspaceId: 'ws-whole-page-era' })
    expect(row.antiPatterns).toEqual({ emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: true, cantFail: false, caughtCheck: false, signInPageCheck: false, yesNoCheck: false })
  })

  it('are written and read back through the repository, and reach the report and its CSV', async () => {
    await getMetricsRepository().writeRunScore({
      runId: RUN_ID,
      workspaceId: 'ws-new-flags',
      testName: 'New flags test',
      evidence,
      behaviorCorrectness: 3, assertionQuality: 1, flakeResistance: 3, locatorStrategy: 3, maintainability: 3,
      tqi: 50,
      antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: false, cantFail: true, caughtCheck: true, signInPageCheck: true },
      schemaVersion: 2,
    } as never)
    const [row] = await getMetricsRepository().findRunScores({ workspaceId: 'ws-new-flags' })
    expect(row.antiPatterns).toMatchObject({ cantFail: true, caughtCheck: true, signInPageCheck: true })
    const report = await getTestQualityReport({ workspaceId: 'ws-new-flags' })
    const reported = report.rows.find(r => r.runId === RUN_ID)!
    expect(reported.antiPatterns).toMatchObject({ cantFail: true, caughtCheck: true, signInPageCheck: true })
    const [header, line] = testQualityReportToCsv([reported], 'scores').split('\r\n')
    const at = (name: string) => line!.split(',')[header!.split(',').indexOf(name)]
    expect(at("Flag: check that can't fail")).toBe('true')
    expect(at('Flag: failure caught')).toBe('true')
    expect(at('Flag: sign-in page check')).toBe('true')
  })
})

describe.skipIf(!mongoReachable)('the flag for a yes-or-no check', () => {
  const evidence = {
    actionPerformed: 'a', strongestAssertion: 'b', behaviorEvidence: 'c',
    flakeEvidence: 'd', locatorEvidence: 'e', maintainabilityEvidence: 'f',
  }

  it('reads as false on a row saved before it, through the repository and the Test quality report', async () => {
    // Stored the way rows were before the flag: the seven others, no eighth.
    await getRunScoreModel().collection.insertOne({
      _id: 'pre-yes-no-score' as never,
      runId: RUN_ID,
      workspaceId: 'ws-pre-yes-no',
      testName: 'Pre yes-or-no test',
      evidence,
      behaviorCorrectness: 3, assertionQuality: 3, flakeResistance: 3, locatorStrategy: 3, maintainability: 3,
      tqi: 60,
      antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: false, cantFail: true, caughtCheck: false, signInPageCheck: false },
      schemaVersion: 2,
      createdAt,
    })
    const [row] = await getMetricsRepository().findRunScores({ workspaceId: 'ws-pre-yes-no' })
    expect(row.antiPatterns).toMatchObject({ cantFail: true, yesNoCheck: false })
    const report = await getTestQualityReport({ workspaceId: 'ws-pre-yes-no' })
    expect(report.rows.find(r => r.runId === RUN_ID)?.antiPatterns.yesNoCheck).toBe(false)
    // The stored row itself is untouched: no migration.
    const stored = await getRunScoreModel().collection.findOne({ _id: 'pre-yes-no-score' as never })
    expect(stored?.antiPatterns).not.toHaveProperty('yesNoCheck')
  })

  it('reads the heal flag as false on a heal saved before it, through the repository and the Heal quality report', async () => {
    await getRunHealScoreModel().collection.insertOne({
      _id: 'pre-yes-no-heal' as never,
      runId: RUN_ID,
      workspaceId: 'ws-pre-yes-no',
      testName: 'Pre yes-or-no heal',
      evidence: { failureContext: 'a', repairEvidence: 'b', intentEvidence: 'c', oracleEvidence: 'd', patchEvidence: 'e' },
      intentPreservation: 3, repairCorrectness: 3, oraclePreservation: 3, patchMinimality: 3,
      hqi: 60,
      deltaFlags: {
        introducedEmptyAssertion: false, introducedUrlRegexOr: false, introducedSilentSkipGuard: false,
        introducedWholePageVisible: false, introducedCantFail: false, introducedCaughtCheck: false, introducedSignInPageCheck: true,
        testRemovedOrSkipped: false, assertionCountDelta: 0, healedTestPassed: true,
      },
      schemaVersion: 2,
      createdAt,
    })
    const [heal] = await getMetricsRepository().findRunHealScores({ workspaceId: 'ws-pre-yes-no' })
    expect(heal.deltaFlags).toMatchObject({ introducedSignInPageCheck: true, introducedYesNoCheck: false })
    const report = await getHealQualityReport({ workspaceId: 'ws-pre-yes-no' })
    expect(report.rows.find(r => r.runId === RUN_ID)?.deltaFlags.introducedYesNoCheck).toBe(false)
  })

  it('is written and read back as true, and reaches the report and its CSV', async () => {
    await getMetricsRepository().writeRunScore({
      runId: RUN_ID,
      workspaceId: 'ws-yes-no',
      testName: 'Yes-or-no test',
      evidence,
      behaviorCorrectness: 3, assertionQuality: 3, flakeResistance: 3, locatorStrategy: 3, maintainability: 2,
      tqi: 55,
      antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: false, cantFail: false, caughtCheck: false, signInPageCheck: false, yesNoCheck: true },
      schemaVersion: 2,
    } as never)
    const [row] = await getMetricsRepository().findRunScores({ workspaceId: 'ws-yes-no' })
    expect(row.antiPatterns.yesNoCheck).toBe(true)
    const report = await getTestQualityReport({ workspaceId: 'ws-yes-no' })
    const reported = report.rows.find(r => r.runId === RUN_ID)!
    expect(reported.antiPatterns.yesNoCheck).toBe(true)
    const [header, line] = testQualityReportToCsv([reported], 'scores').split('\r\n')
    expect(line!.split(',')[header!.split(',').indexOf('Flag: yes-or-no check')]).toBe('true')
  })
})
