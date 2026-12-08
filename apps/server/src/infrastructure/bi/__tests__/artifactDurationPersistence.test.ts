/**
 * Per-artifact duration actually reaches storage.
 *
 * The reason this file exists: the Mongo update builders enumerate every
 * optional field one at a time with an explicit set-or-unset. A field
 * missing from that list is silently never written — the model accepts it,
 * the auditor stage sets it, every unit test above this layer passes, and
 * the column renders empty forever. Nothing fails; the feature just does
 * not work.
 *
 * So the assertion here is deliberately at the write boundary rather than
 * on a model type or a service return value.
 *
 * Heal-score coverage lives in `runHealScore.test.ts`, beside the existing
 * `healingTokens` set/unset tests it mirrors.
 *
 * The per-artifact COST was added later, alongside the duration, and hit
 * exactly the trap described above, so its coverage lives here too.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const updateOne = vi.fn(async () => ({ acknowledged: true }))

vi.mock('@server/db/biModels/RunPlanScore.js', () => ({
  getRunPlanScoreModel: () => ({ updateOne }),
}))

const { buildRunScoreUpdate, getMetricsRepository } = await import('../mongoMetricsRepository.js')

const runScoreInput = (over: Record<string, unknown> = {}) => ({
  runId: 'run-1',
  workspaceId: 'ws-1',
  testName: 'Checkout',
  tqi: 70,
  behaviorCorrectness: 3,
  assertionQuality: 3,
  flakeResistance: 3,
  locatorStrategy: 3,
  maintainability: 3,
  antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false },
  evidence: {},
  schemaVersion: 2,
  ...over,
}) as Parameters<typeof buildRunScoreUpdate>[0]

const planScoreInput = (over: Record<string, unknown> = {}) => ({
  runId: 'run-1',
  workspaceId: 'ws-1',
  evidence: {},
  objectiveCompletion: 3,
  pqi: 70,
  tests: [],
  flags: {},
  schemaVersion: 2,
  ...over,
}) as never

beforeEach(() => updateOne.mockClear())

describe("a test's place in its script reaches the run-score write", () => {
  it('is $set when known, a 0 included, and $unset when not', () => {
    const first = buildRunScoreUpdate(runScoreInput({ testIndex: 0 })) as { $set: Record<string, unknown> }
    expect(first.$set.testIndex).toBe(0)
    const unknown = buildRunScoreUpdate(runScoreInput()) as { $set: Record<string, unknown>; $unset: Record<string, unknown> }
    expect(unknown.$unset.testIndex).toBe('')
    expect(unknown.$set).not.toHaveProperty('testIndex')
  })
})

describe('generationDurationMs reaches the run-score write', () => {
  it('is $set when captured', () => {
    const doc = buildRunScoreUpdate(runScoreInput({ generationDurationMs: 4_200 })) as {
      $set: Record<string, unknown>
    }
    expect(doc.$set.generationDurationMs).toBe(4_200)
  })

  it('is $unset when absent, so a retry clears a prior write rather than inheriting it', () => {
    const doc = buildRunScoreUpdate(runScoreInput()) as {
      $set: Record<string, unknown>
      $unset: Record<string, unknown>
    }
    expect(doc.$unset.generationDurationMs).toBe('')
    expect(doc.$set).not.toHaveProperty('generationDurationMs')
  })

  it('persists a genuine zero rather than treating it as absent', () => {
    // 0ms is a real measurement (a cached or trivially fast generation).
    // A truthiness check here would silently drop it and the row would
    // read "never measured" instead.
    const doc = buildRunScoreUpdate(runScoreInput({ generationDurationMs: 0 })) as {
      $set: Record<string, unknown>
    }
    expect(doc.$set.generationDurationMs).toBe(0)
  })
})

describe('planningDurationMs reaches the plan-score write', () => {
  it('is $set when captured', async () => {
    await getMetricsRepository().writeRunPlanScore(
      planScoreInput({ planningDurationMs: 31_000 }),
    )
    const [, update] = updateOne.mock.calls[0] as unknown as [unknown, { $set: Record<string, unknown> }]
    expect(update.$set.planningDurationMs).toBe(31_000)
  })

  it('is $unset when absent', async () => {
    await getMetricsRepository().writeRunPlanScore(planScoreInput())
    const [, update] = updateOne.mock.calls[0] as unknown as [unknown, { $unset: Record<string, unknown> }]
    expect(update.$unset.planningDurationMs).toBe('')
  })
})


/**
 * Per-artifact cost actually reaches storage.
 *
 * Same trap as the duration above, and worth restating because it is what
 * makes stamping worth anything: the auditor can compute the cost perfectly
 * and every test at that layer can pass, while the field is dropped here and
 * the report shows a dash forever. The unit tests upstream assert on the
 * INPUT to the write; these assert on the document that reaches Mongo.
 */
describe('generationCostCents reaches the run-score write', () => {
  it('is $set when stamped', () => {
    const doc = buildRunScoreUpdate(runScoreInput({ generationCostCents: 200 })) as {
      $set: Record<string, unknown>
    }
    expect(doc.$set.generationCostCents).toBe(200)
  })

  it('is $unset when absent, so a re-audit clears a prior figure rather than inheriting it', () => {
    const doc = buildRunScoreUpdate(runScoreInput()) as {
      $set: Record<string, unknown>
      $unset: Record<string, unknown>
    }
    expect(doc.$unset.generationCostCents).toBe('')
    expect(doc.$set).not.toHaveProperty('generationCostCents')
  })

  it('persists a genuine zero rather than treating it as absent', () => {
    // 0¢ is a real price — a free model. Absent means "we could not price
    // it" and renders as a dash, so the two must not collapse.
    const doc = buildRunScoreUpdate(runScoreInput({ generationCostCents: 0 })) as {
      $set: Record<string, unknown>
    }
    expect(doc.$set.generationCostCents).toBe(0)
  })
})

describe('planningCostCents reaches the plan-score write', () => {
  it('is $set when stamped', async () => {
    await getMetricsRepository().writeRunPlanScore(planScoreInput({ planningCostCents: 200 }))
    const [, update] = updateOne.mock.calls[0] as unknown as [unknown, { $set: Record<string, unknown> }]
    expect(update.$set.planningCostCents).toBe(200)
  })

  it('is $unset when absent', async () => {
    await getMetricsRepository().writeRunPlanScore(planScoreInput())
    const [, update] = updateOne.mock.calls[0] as unknown as [unknown, { $unset: Record<string, unknown> }]
    expect(update.$unset.planningCostCents).toBe('')
  })
})

/**
 * testCaseId actually reaches the run-score write.
 *
 * Same set-or-unset trap: leave it out of the builder enumeration and the
 * per-test Cost report can never join generation cost to a test by id — the
 * auditor holds the id, the model accepts it, and it silently never writes.
 */
describe('testCaseId reaches the run-score write', () => {
  it('is $set when stamped', () => {
    const doc = buildRunScoreUpdate(runScoreInput({ testCaseId: 'tc-1' })) as {
      $set: Record<string, unknown>
    }
    expect(doc.$set.testCaseId).toBe('tc-1')
  })

  it('is $unset when absent, so a re-audit clears a prior id rather than inheriting it', () => {
    const doc = buildRunScoreUpdate(runScoreInput()) as {
      $set: Record<string, unknown>
      $unset: Record<string, unknown>
    }
    expect(doc.$unset.testCaseId).toBe('')
    expect(doc.$set).not.toHaveProperty('testCaseId')
  })
})
