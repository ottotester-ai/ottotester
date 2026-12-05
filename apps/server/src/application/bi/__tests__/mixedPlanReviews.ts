/**
 * A mixed set of saved plan reviews, shared by the plan report, CSV and
 * dashboard tests so each reader is checked against the same rows.
 *
 * From audit schema 5, "Covers test objective" (`objectiveCompletion`) is
 * scored for each test. Before that it was scored once for the whole
 * plan. The set holds newer plans of one and three tests, an older plan,
 * and an empty plan of each version.
 */
import type { IRunPlanScore } from '@server/db/biModels/RunPlanScore.js'

type TestSpec = { testName: string; objectiveCompletion?: number; objectiveEvidence?: string }

function planReview(
  runId: string,
  schemaVersion: number,
  tests: TestSpec[],
  plan: { objectiveCompletion?: number; objectiveEvidence?: string } = {},
): IRunPlanScore {
  return {
    _id: runId,
    runId,
    workspaceId: 'ws-test',
    applicationId: 'app-1',
    variantId: 'var-1',
    evidence: {
      requestSummary: `asked for ${runId}`,
      ...(plan.objectiveEvidence ? { objectiveEvidence: plan.objectiveEvidence } : {}),
    },
    ...(plan.objectiveCompletion !== undefined ? { objectiveCompletion: plan.objectiveCompletion } : {}),
    pqi: 70,
    tests: tests.map(t => ({
      testName: t.testName,
      evidence: {
        representativeStep: 's',
        strongestExpect: 'e',
        ...(t.objectiveEvidence ? { objectiveEvidence: t.objectiveEvidence } : {}),
      },
      ...(t.objectiveCompletion !== undefined ? { objectiveCompletion: t.objectiveCompletion } : {}),
      oracleQuality: 3,
      stepExecutability: 3,
    })),
    flags: { testWithNoExpects: 0, outcomeStepMissingExpect: 0, weakExpect: 0, duplicateTestNames: 0, missingFixtureForRole: 0 },
    schemaVersion,
    createdAt: new Date('2026-05-19T12:00:00Z'),
  } as unknown as IRunPlanScore
}

export const MIXED_PLAN_REVIEWS: IRunPlanScore[] = [
  planReview('v5-one', 5, [{ testName: 'only', objectiveCompletion: 2, objectiveEvidence: 'Only words' }]),
  planReview('v5-three', 5, [
    { testName: 'a', objectiveCompletion: 4, objectiveEvidence: 'A words' },
    { testName: 'b', objectiveCompletion: 0 },
    { testName: 'c', objectiveCompletion: 3, objectiveEvidence: 'C words' },
  ]),
  planReview('v4', 4, [{ testName: 'old-1' }, { testName: 'old-2' }], { objectiveCompletion: 3, objectiveEvidence: 'Plan-wide words' }),
  planReview('v5-empty', 5, []),
  planReview('v4-empty', 4, [], { objectiveCompletion: 1, objectiveEvidence: 'Empty plan words' }),
]

/** The objective samples the set adds to an average: one per test on the
 * newer plans (2, 4, 0, 3), one per older plan (3, 1), none for the newer
 * empty plan. */
export const MIXED_OBJECTIVE_SAMPLES = [2, 4, 0, 3, 3, 1]
