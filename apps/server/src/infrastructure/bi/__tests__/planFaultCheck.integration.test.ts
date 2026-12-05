/**
 * The plan audit's per-test `faultCheck` and objective score, and its
 * counts of where the pre-scan and the judge disagree, survive the write
 * to the analytics database.
 *
 * The plan-score write `$set`s the whole `tests` array and the flag
 * counts, and Mongoose drops any field its schema does not list, without
 * an error. A unit test with a mocked model cannot see that, so this one
 * writes through the real repository and reads the row back.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

// A stand-in judge: the model call is the only thing replaced, so the
// audit runs its real checks, caps and save.
const judge = vi.hoisted(() => ({ answer: undefined as unknown }))
vi.mock('@server/infrastructure/llm/index.js', async () => ({
  ...(await vi.importActual<typeof import('@server/infrastructure/llm/index.js')>('@server/infrastructure/llm/index.js')),
  callLlm: vi.fn(async () => ({
    toolCalls: [{ toolName: 'submitAudit', args: judge.answer }],
    text: '',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  })),
}))
vi.mock('@server/infrastructure/observability/index.js', () => ({
  getProvider: () => ({ enabled: false, recordScore: vi.fn() }),
}))

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-plan-fault-check-integration'
const TEST_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const { connectBiDB, disconnectBiDB } = await import('@server/db/biConnection.js')
const { getRunPlanScoreModel } = await import('@server/db/biModels/RunPlanScore.js')
const { getMetricsRepository } = await import('@server/infrastructure/bi/index.js')
const { auditPlannerBatch } = await import('@server/application/agents/auditor/index.js')

const mongoReachable = await probeBiMongo(TEST_BI_URI)

const RUN_ID = 'run-plan-fault-check'
const DISAGREE_RUN_ID = 'run-plan-disagreements'
const OLD_RUN_ID = 'run-plan-before-disagreements'
const REPEAT_RUN_ID = 'run-plan-weak-repeat'
const SIGN_IN_RUN_ID = 'run-plan-sign-in-page'
const FRESH_RUN_ID = 'run-plan-objective-fresh'
const OVERWRITE_RUN_ID = 'run-plan-objective-over-v4'
const BOTH_SHAPES_RUN_ID = 'run-plan-objective-both-shapes'
const OLD_SHAPE_RUN_ID = 'run-plan-objective-old-shape'

afterAll(async () => {
  if (!mongoReachable) return
  await getRunPlanScoreModel().deleteMany({ runId: { $in: [RUN_ID, DISAGREE_RUN_ID, OLD_RUN_ID, REPEAT_RUN_ID, SIGN_IN_RUN_ID, FRESH_RUN_ID, OVERWRITE_RUN_ID, BOTH_SHAPES_RUN_ID, OLD_SHAPE_RUN_ID] } })
  await disconnectBiDB()
})

describe.skipIf(!mongoReachable)('the plan audit\'s faultCheck', () => {
  it('is stored with the test\'s evidence', async () => {
    await getMetricsRepository().writeRunPlanScore({
      runId: RUN_ID,
      workspaceId: 'ws-1',
      evidence: { requestSummary: 'summary' },
      pqi: 60,
      tests: [{
        testName: 'Filter by status',
        objectiveCompletion: 3,
        evidence: {
          representativeStep: 'Choose Active in the status filter',
          strongestExpect: 'the results list is visible',
          faultCheck: 'none: the status filter is ignored',
        },
        oracleQuality: 1,
        stepExecutability: 3,
      }],
      flags: { testWithNoExpects: 0, outcomeStepMissingExpect: 0, weakExpect: 0, duplicateTestNames: 0, missingFixtureForRole: 0 },
      schemaVersion: 5,
    })

    const row = await getRunPlanScoreModel().findOne({ runId: RUN_ID }).lean()
    expect(row?.tests[0].evidence.faultCheck).toBe('none: the status filter is ignored')
    expect(row?.tests[0].oracleQuality).toBe(1)
  })
})

describe.skipIf(!mongoReachable)('the plan audit\'s disagreement counts', () => {
  const flags = { testWithNoExpects: 0, outcomeStepMissingExpect: 0, weakExpect: 2, duplicateTestNames: 0, missingFixtureForRole: 0 }
  const score = (runId: string, flagCounts: typeof flags & { flaggedButModelCatches?: number; modelMissesButNotFlagged?: number }) => ({
    runId,
    workspaceId: 'ws-1',
    evidence: { requestSummary: 'summary' },
    pqi: 74,
    tests: [],
    flags: flagCounts,
    schemaVersion: 5,
  })

  it('are stored with the other flag counts', async () => {
    await getMetricsRepository().writeRunPlanScore(score(DISAGREE_RUN_ID, { ...flags, flaggedButModelCatches: 1, modelMissesButNotFlagged: 1 }))

    const row = await getRunPlanScoreModel().findOne({ runId: DISAGREE_RUN_ID }).lean()
    expect(row?.flags.flaggedButModelCatches).toBe(1)
    expect(row?.flags.modelMissesButNotFlagged).toBe(1)
    expect(row?.flags.weakExpect).toBe(2)
  })

  it('read as missing, not zero, on a row saved without them', async () => {
    await getMetricsRepository().writeRunPlanScore(score(OLD_RUN_ID, flags))

    const row = await getRunPlanScoreModel().findOne({ runId: OLD_RUN_ID }).lean()
    expect(row?.flags.flaggedButModelCatches).toBeUndefined()
    expect(row?.flags.modelMissesButNotFlagged).toBeUndefined()
  })

  it('keep the weak-check count under its name on a first and a repeat write of a run', async () => {
    await getMetricsRepository().writeRunPlanScore(score(REPEAT_RUN_ID, { ...flags, weakExpect: 3 }))
    const first = await getRunPlanScoreModel().findOne({ runId: REPEAT_RUN_ID }).lean()
    expect(first?.flags.weakExpect).toBe(3)

    await getMetricsRepository().writeRunPlanScore(score(REPEAT_RUN_ID, { ...flags, weakExpect: 1 }))
    const raw = await getRunPlanScoreModel().collection.findOne({ runId: REPEAT_RUN_ID })
    expect(raw?.flags).toEqual({ ...flags, weakExpect: 1 })
  })
})

describe.skipIf(!mongoReachable)("the plan audit's sign-in page flag", () => {
  it('is stored with the flag counts, and is missing on a row saved without it', async () => {
    const row = (runId: string, signInPageCheck?: number) => ({
      runId,
      workspaceId: 'ws-1',
      evidence: { requestSummary: 'summary' },
      pqi: 60,
      tests: [],
      flags: { testWithNoExpects: 0, outcomeStepMissingExpect: 0, weakExpect: 0, duplicateTestNames: 0, missingFixtureForRole: 0, ...(signInPageCheck !== undefined ? { signInPageCheck } : {}) },
      schemaVersion: 5,
    })
    await getMetricsRepository().writeRunPlanScore(row(SIGN_IN_RUN_ID, 1))
    expect((await getRunPlanScoreModel().findOne({ runId: SIGN_IN_RUN_ID }).lean())?.flags.signInPageCheck).toBe(1)
  })
})

describe.skipIf(!mongoReachable)("the plan audit's objective score, saved per test", () => {
  const plan = {
    overview: 'Records',
    suites: [{
      name: 'Records',
      tests: ['Add a record', 'Delete a record'].map(name => ({
        name,
        file: `tests/${name.toLowerCase().replace(/ /g, '-')}.spec.ts`,
        steps: [{ perform: 'Click Save', expect: [{ kind: 'freeform', text: 'The record list changes' }] }],
      })),
    }],
  } as never
  const test = (testName: string, objectiveCompletion: number, objectiveEvidence?: string) => ({
    testName,
    evidence: {
      ...(objectiveEvidence ? { objectiveEvidence } : {}),
      representativeStep: 'Click Save',
      strongestExpect: 'The record list changes',
      faultCheck: 'Fault: the save is ignored. "The record list changes" would fail.',
    },
    objectiveCompletion,
    oracleQuality: 3,
    stepExecutability: 3,
  })
  const audit = async (runId: string, oldFieldsToo = false) => {
    judge.answer = {
      planEvidence: { requestSummary: 'Add and delete records.', ...(oldFieldsToo ? { objectiveEvidence: 'The plan covers most of it.' } : {}) },
      ...(oldFieldsToo ? { objectiveCompletion: 2 } : {}),
      // The second test's judge wrote no words for its objective score.
      tests: [test('Add a record', 4, 'Targets adding, which was asked.'), test('Delete a record', 1)],
    }
    process.env.AUDITOR_ENABLED = 'true'
    await auditPlannerBatch({ runId, workspaceId: 'ws-1', orgId: 'org-1' }, { plan, request: {} as never })
    return getRunPlanScoreModel().collection.findOne({ runId })
  }
  const expectPerTestShape = (row: Record<string, any> | null) => {
    expect(row?.schemaVersion).toBe(5)
    expect(row).not.toHaveProperty('objectiveCompletion')
    expect(row?.evidence).toEqual({ requestSummary: 'Add and delete records.' })
    expect(row?.tests.map((t: any) => [t.testName, t.objectiveCompletion, t.evidence.objectiveEvidence])).toEqual([
      ['Add a record', 4, 'Targets adding, which was asked.'],
      ['Delete a record', 1, undefined],
    ])
    // (4×40 + 3×35 + 3×25) / 4 = 85 and (1×40 + 3×35 + 3×25) / 4 = 55; mean 70.
    expect(row?.pqi).toBe(70)
  }

  it('is stored on each test of a fresh review, with no plan-wide score or words', async () => {
    expectPerTestShape(await audit(FRESH_RUN_ID))
  })

  it('saves neither plan-wide field when the judge answers with them as well as the per-test ones', async () => {
    expectPerTestShape(await audit(BOTH_SHAPES_RUN_ID, true))
  })

  // Instructions an admin edited before the objective was per test can
  // make the judge answer in the old shape. The review is still saved, in
  // the older shape every reader already shows.
  it('saves an answer in the old shape as an older review, with the old PQI', async () => {
    const { objectiveCompletion: _a, evidence: { objectiveEvidence: _b, ...oldEvidence }, ...rest } = test('Add a record', 0)
    judge.answer = {
      planEvidence: { requestSummary: 'Add and delete records.', objectiveEvidence: 'The plan covers most of it.' },
      objectiveCompletion: 2,
      tests: [{ ...rest, evidence: oldEvidence }],
    } as never
    process.env.AUDITOR_ENABLED = 'true'
    await auditPlannerBatch({ runId: OLD_SHAPE_RUN_ID, workspaceId: 'ws-1', orgId: 'org-1' }, { plan, request: {} as never })
    const row = await getRunPlanScoreModel().collection.findOne({ runId: OLD_SHAPE_RUN_ID })
    expect(row?.schemaVersion).toBe(4)
    expect(row?.objectiveCompletion).toBe(2)
    expect(row?.evidence).toEqual({ requestSummary: 'Add and delete records.', objectiveEvidence: 'The plan covers most of it.' })
    expect(row?.tests).toHaveLength(1)
    expect(row?.tests[0]).not.toHaveProperty('objectiveCompletion')
    // The old formula: (2×40 + 3×35 + 3×25) / 4 = 65.
    expect(row?.pqi).toBe(65)
  })

  it("leaves neither plan-wide field behind when it overwrites an older review of the same run", async () => {
    await getRunPlanScoreModel().collection.insertOne({
      _id: OVERWRITE_RUN_ID as never,
      runId: OVERWRITE_RUN_ID,
      workspaceId: 'ws-1',
      evidence: { requestSummary: 'old summary', objectiveEvidence: 'The plan covers most of it.' },
      objectiveCompletion: 2,
      pqi: 60,
      tests: [{ testName: 'Add a record', evidence: { representativeStep: 's', strongestExpect: 'e' }, oracleQuality: 3, stepExecutability: 3 }],
      flags: { testWithNoExpects: 0, outcomeStepMissingExpect: 0, weakExpect: 0, duplicateTestNames: 0, missingFixtureForRole: 0 },
      schemaVersion: 4,
      createdAt: new Date('2026-11-01T00:00:00Z'),
    })
    expectPerTestShape(await audit(OVERWRITE_RUN_ID))
    expect(await getRunPlanScoreModel().countDocuments({ runId: OVERWRITE_RUN_ID })).toBe(1)
  })
})
