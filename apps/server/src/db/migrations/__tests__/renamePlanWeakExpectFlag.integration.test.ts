/**
 * Real-Mongo test for the startup step that renames the plan audit's
 * weak-check count. Seeds raw documents, because the Mongoose schema no
 * longer knows the old field. Checks each starting state, that a second
 * run writes nothing, and that a count saved under the old name reads the
 * same through the real repository, dashboard rollup, report and CSV.
 *
 * Skips when Mongo isn't reachable on the dev port; CI runs it.
 */
import mongoose from 'mongoose'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-rename-plan-weak-expect-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

const OLD = 'vacuousExpect'
const WS = 'ws-weak'

const reachable = await probeBiMongo(TEST_URI)
if (reachable) {
  // The report names each row's workspace and app from the main database.
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
}

const { getBiConnection, disconnectBiDB } = await import('@server/db/biConnection.js')
const { renamePlanWeakExpectFlag } = await import('../renamePlanWeakExpectFlag.js')
const { getMetricsRepository } = await import('@server/infrastructure/bi/index.js')
const { getPlanQualityCharts } = await import('@server/application/bi/dashboardService.js')
const { getPlanQualityReport } = await import('@server/application/bi/qualityReports.js')
const { planQualityReportToCsv } = await import('@server/application/bi/qualityReportsCsv.js')

afterAll(async () => {
  if (!reachable) return
  await getBiConnection().db!.dropDatabase()
  await disconnectBiDB()
  await mongoose.disconnect()
})

const otherFlags = { testWithNoExpects: 1, outcomeStepMissingExpect: 2, duplicateTestNames: 3, missingFixtureForRole: 4 }

function planRow(runId: string, flags: Record<string, number>) {
  return {
    runId, workspaceId: WS, applicationId: 'app-weak', variantId: 'var-weak',
    evidence: { requestSummary: 'summary', objectiveEvidence: 'objective' },
    objectiveCompletion: 3, pqi: 60,
    tests: [{ testName: `T ${runId}`, evidence: { representativeStep: 's', strongestExpect: 'e', faultCheck: 'f' }, stepExecutability: 3, oracleQuality: 2 }],
    flags: { ...otherFlags, ...flags },
    schemaVersion: 3, createdAt: new Date(), updatedAt: new Date(),
  }
}

describe.skipIf(!reachable)('renamePlanWeakExpectFlag', () => {
  const col = () => getBiConnection().db!.collection('runPlanScore')
  const flagsOf = async () =>
    Object.fromEntries((await col().find({}).toArray()).map(d => [String(d.runId), d.flags]))

  beforeEach(async () => {
    await col().deleteMany({})
    await col().insertMany([
      planRow('old', { [OLD]: 7 }),
      planRow('both', { [OLD]: 7, weakExpect: 0 }),
      planRow('new', { weakExpect: 5 }),
      planRow('neither', {}),
    ])
  })

  it('moves the old count to the new name, keeps the new one when both exist, and leaves the rest alone', async () => {
    expect(await renamePlanWeakExpectFlag()).toEqual({ renamed: 1, droppedDuplicate: 1 })
    const flags = await flagsOf()
    expect(flags.old).toEqual({ ...otherFlags, weakExpect: 7 })
    expect(flags.both).toEqual({ ...otherFlags, weakExpect: 0 })
    expect(flags.new).toEqual({ ...otherFlags, weakExpect: 5 })
    expect(flags.neither).toEqual(otherFlags)
  })

  it('writes nothing on a second run, and creates no collection on an empty database', async () => {
    await renamePlanWeakExpectFlag()
    const before = await flagsOf()
    expect(await renamePlanWeakExpectFlag()).toEqual({ renamed: 0, droppedDuplicate: 0 })
    expect(await flagsOf()).toEqual(before)

    // Only this collection is checked: other test files share the server
    // and may add collections of their own meanwhile.
    const hasPlanScores = async () =>
      (await getBiConnection().db!.listCollections({ name: 'runPlanScore' }).toArray()).length > 0
    await col().drop()
    expect(await hasPlanScores()).toBe(false)
    expect(await renamePlanWeakExpectFlag()).toEqual({ renamed: 0, droppedDuplicate: 0 })
    expect(await hasPlanScores()).toBe(false)
  })

  it('reads a count saved under the old name the same through the repository, dashboard, report and CSV', async () => {
    await col().deleteMany({ runId: { $ne: 'old' } })
    await renamePlanWeakExpectFlag()

    const [row] = await getMetricsRepository().findRunPlanScores({ workspaceId: WS })
    expect(row?.flags.weakExpect).toBe(7)

    const charts = await getPlanQualityCharts({ workspaceId: WS })
    expect(charts.flagRate[0]?.weakExpect).toBe(7)

    const report = await getPlanQualityReport({ workspaceId: WS })
    expect(report.rows[0]?.flags.weakExpect).toBe(7)

    const csv = planQualityReportToCsv(report.rows, 'scores').split('\n')
    const column = csv[0]!.split(',').indexOf('Flag: weak expectation')
    expect(column).toBeGreaterThanOrEqual(0)
    expect(csv[1]!.split(',')[column]).toBe('7')
  })
})
