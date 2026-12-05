/**
 * Turning a finished run into records.
 *
 * The criteria that only this file can prove, because they are about the
 * whole path rather than a shape:
 *
 * Criterion 1 — telemetry off queues nothing and reads nothing.
 * Criterion 4 — the application content sitting beside the numbers in
 *   the same BI documents does not reach the payload.
 * Criterion 5 — a failure anywhere on this path cannot reach a run.
 * Criterion 6 — our hosted service emits through the same code, proven
 *   by running the same collection under both configurations and
 *   comparing what comes out.
 *
 * Plus the regression guard for the mistake this nearly shipped with:
 * the model comes from the agent's execution row, not from the run
 * metrics' `modelSpec`, which only exists on runs from August 2026
 * onward.
 */
import { createHash } from 'node:crypto'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const enqueue = vi.fn()
const enqueueProposals = vi.fn()
vi.mock('@server/domain/telemetry/outboxRepository.js', () => ({
  enqueueRunRecords: (...args: unknown[]) => enqueue(...args),
  enqueueProposalRecords: (...args: unknown[]) => enqueueProposals(...args),
}))

const telemetryIdFor = vi.fn()
vi.mock('@server/domain/telemetry/telemetryIdRepository.js', () => ({
  telemetryIdFor: (...a: unknown[]) => telemetryIdFor(...a),
}))

const findById = vi.fn()
vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findById: (...a: unknown[]) => findById(...a),
}))
const countTestsForVariant = vi.fn()
vi.mock('@server/domain/testCases/caseRepository.js', () => ({
  testCaseRepo: { countTestsForVariant: (...a: unknown[]) => countTestsForVariant(...a) },
}))

const repo = {
  findRunMetricsByRunId: vi.fn(),
  findAgentExecutionsByRunId: vi.fn(),
  findRunScoresByRunId: vi.fn(),
  findRunPlanScoreByRunId: vi.fn(),
  findRunHealScoresByRunId: vi.fn(),
}
vi.mock('@server/infrastructure/bi/mongoMetricsRepository.js', async () => ({
  // The real rule for which objective scores a plan review counts.
  planObjectiveSamples: (await vi.importActual<typeof import('@server/infrastructure/bi/mongoMetricsRepository.js')>(
    '@server/infrastructure/bi/mongoMetricsRepository.js',
  )).planObjectiveSamples,
  getMetricsRepository: () => repo,
}))

const { collectRunRecords, collectProposalRecords } = await import('../collect.js')

const RUN = '1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d'

/** The ids made for telemetry, one per run or proposal, as the repository
 * hands them out: the same one each time it is asked. */
const madeIds = new Map<string, string>()
function madeId(kind: string, ownId: string): string {
  const key = `${kind}:${ownId}`
  if (!madeIds.has(key)) madeIds.set(key, crypto.randomUUID())
  return madeIds.get(key)!
}

/** The own id, its hash, and the hash cut up as a UUID would be. Case
 * folded, because a UUID can be written either way. */
function tracesOf(ownId: string): string[] {
  const hex = createHash('sha256').update(ownId).digest('hex')
  return [ownId, ownId.toLowerCase(), hex, hex.slice(0, 8), hex.slice(20, 32)]
}

/** A run's metrics row, with the fields the record actually reads. */
function metricsRow(over: Record<string, unknown> = {}) {
  return {
    runId: RUN,
    variantId: 'var-1',
    startedAt: new Date('2026-09-09T09:00:00Z'),
    completedAt: new Date('2026-09-09T10:00:00Z'),
    testsPassed: 9,
    testsFailed: 3,
    testScriptCount: 12,
    testCaseCount: 12,
    byAgent: {
      generator: { totalTokens: 41_000, costCents: 12.5, durationMs: 91_000, iters: 4 },
    },
    ...over,
  }
}

/** The generator ran, and the auditor graded it. */
function executions(over: Record<string, unknown>[] = []) {
  return [
    { agent: 'generator', agentModel: 'openrouter:z-ai/glm-4.7-flash', iterationsConsumed: 4 },
    {
      agent: 'auditor',
      stage: 'generator',
      agentModel: 'anthropic:claude-opus-4-6',
      promptVersion: 3,
    },
    ...over,
  ]
}

/** A generator score, carrying the application content the real row
 * carries in the same document. */
const SECRETS = {
  testName: 'Search for patent US-0123456-A and confirm the owner',
  evidence: { summary: 'A staff portal for filing immigration benefit requests' },
}

function generatorScore(over: Record<string, unknown> = {}) {
  return {
    runId: RUN,
    tqi: 82,
    behaviorCorrectness: 4,
    assertionQuality: 3,
    flakeResistance: 3,
    locatorStrategy: 4,
    maintainability: 3,
    antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: true },
    ...SECRETS,
    ...over,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  madeIds.clear()
  telemetryIdFor.mockImplementation(async (kind: string, ownId: string) => madeId(kind, ownId))
  enqueue.mockResolvedValue({ kind: 'queued', rows: 1 })
  repo.findRunMetricsByRunId.mockResolvedValue(metricsRow())
  repo.findAgentExecutionsByRunId.mockResolvedValue(executions())
  repo.findRunScoresByRunId.mockResolvedValue([generatorScore()])
  repo.findRunPlanScoreByRunId.mockResolvedValue(null)
  repo.findRunHealScoresByRunId.mockResolvedValue([])
  findById.mockResolvedValue({
    _id: 'var-1',
    scan: {
      framework: 'HSTS, Next.js, React, Webpack',
      renderingType: 'spa',
      authFields: [],
      authCandidates: [{ url: 'https://login.acme.okta.com/authorize', source: 'planner' }],
      authRequired: false,
      applicationSummary: SECRETS.evidence.summary,
    },
  })
  countTestsForVariant.mockResolvedValue(37)
})

/** The records handed to the queue by the last call. */
function queuedRecords() {
  return enqueue.mock.calls.flatMap((c) => c[0] as Record<string, unknown>[])
}

describe('an install with telemetry off', () => {
  it('queues nothing and does not even read the run', async () => {
    // Criterion 1 at the earliest possible layer. Nothing is read, so
    // there is nothing to accidentally send.
    const result = await collectRunRecords(RUN, { TELEMETRY_ENABLED: 'false' })
    expect(telemetryIdFor).not.toHaveBeenCalled()
    expect(result).toEqual({ queued: 0, skipped: { 'telemetry-off': 1 } })
    expect(repo.findRunMetricsByRunId).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('stops for a near-miss setting name too', async () => {
    const result = await collectRunRecords(RUN, { DISABLE_TELEMETRY: '1' })
    expect(result.queued).toBe(0)
    expect(enqueue).not.toHaveBeenCalled()
  })
})

describe('a finished run', () => {
  it('queues a record carrying the model, the judge and the app shape', async () => {
    const result = await collectRunRecords(RUN, {})
    expect(result.queued).toBe(1)

    const [record] = queuedRecords()
    expect(record).toMatchObject({
      runId: madeId('run', RUN),
      agentRole: 'generator',
      part: 'totals',
      model: 'z-ai/glm-4.7-flash',
      modelFloats: false,
      judge: { model: 'anthropic/claude-opus-4-6', modelFloats: false, promptVersion: 3 },
      appShape: { frameworks: ['react', 'next-js'], spa: true, authType: 'sso', testCountBand: '10-50' },
      agent: { tokens: 41_000, costCents: 12.5, durationMs: 91_000, iterations: 4 },
      outcome: { testsPassed: 9, testsFailed: 3, scriptsGenerated: 12, testsExecuted: 12 },
    })
  })

  it('takes the model from the execution row, not from the run metrics', async () => {
    // The mistake this nearly shipped with. `byAgent.<agent>.modelSpec`
    // only exists on runs from August 2026 onward, so an emitter reading
    // it would have sent `model: null` for two thirds of this database
    // while looking entirely correct.
    repo.findRunMetricsByRunId.mockResolvedValue(
      metricsRow({
        byAgent: { generator: { totalTokens: 1, costCents: 0, durationMs: 1, iters: 1 } },
      }),
    )
    await collectRunRecords(RUN, {})
    expect(queuedRecords()[0]!.model).toBe('z-ai/glm-4.7-flash')
  })

  it('turns each anti-pattern into the count the pool takes', async () => {
    const [record] = (await collectRunRecords(RUN, {}), queuedRecords())
    expect((record!.scores as { flags: unknown }[])[0]!.flags).toEqual({
      emptyAssertion: 0,
      urlRegexOr: 0,
      silentSkipGuard: 1,
    })
  })

  it('leaves the whole-page flag out, because the receiver refuses a flag it does not list', async () => {
    repo.findRunScoresByRunId.mockResolvedValue([
      generatorScore({ antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: true } }),
    ])
    const [record] = (await collectRunRecords(RUN, {}), queuedRecords())
    expect((record!.scores as { flags: unknown }[])[0]!.flags).toEqual({
      emptyAssertion: 0,
      urlRegexOr: 0,
      silentSkipGuard: 0,
    })
  })

  it('sends one record per agent that was scored', async () => {
    repo.findRunPlanScoreByRunId.mockResolvedValue({
      runId: RUN,
      pqi: 71,
      objectiveCompletion: 3,
      tests: [{ oracleQuality: 4, stepExecutability: 3 }, { oracleQuality: 3, stepExecutability: 2 }],
      flags: { weakExpect: 2 },
    })
    repo.findAgentExecutionsByRunId.mockResolvedValue(
      executions([
        { agent: 'planner', agentModel: 'openrouter:z-ai/glm-4.7-flash', iterationsConsumed: 1 },
        { agent: 'auditor', stage: 'planner', agentModel: 'anthropic:claude-opus-4-6', promptVersion: 2 },
      ]),
    )
    await collectRunRecords(RUN, {})
    expect(queuedRecords().map((r) => r.agentRole).sort()).toEqual(['generator', 'planner'])
  })

  it('averages the planner per-test dimensions and rounds them', async () => {
    repo.findRunScoresByRunId.mockResolvedValue([])
    repo.findRunPlanScoreByRunId.mockResolvedValue({
      runId: RUN,
      pqi: 71,
      objectiveCompletion: 3,
      tests: [{ oracleQuality: 4, stepExecutability: 3 }, { oracleQuality: 3, stepExecutability: 2 }],
      flags: {},
    })
    repo.findAgentExecutionsByRunId.mockResolvedValue([
      { agent: 'planner', agentModel: 'openrouter:z-ai/glm-4.7', iterationsConsumed: 1 },
      { agent: 'auditor', stage: 'planner', agentModel: 'anthropic:claude-opus-4-6', promptVersion: 2 },
    ])
    await collectRunRecords(RUN, {})
    const score = (queuedRecords()[0]!.scores as { dimensions: Record<string, number> }[])[0]!
    // 3.5 and 2.5 round to 4 and 3. An older plan's one objective score is sent as it was.
    expect(score.dimensions).toEqual({
      objectiveCompletion: 3,
      oracleQuality: 4,
      stepExecutability: 3,
    })
  })

  it('sends the mean of the tests\' own objective scores for a newer plan, rounded the same way', async () => {
    repo.findRunScoresByRunId.mockResolvedValue([])
    repo.findRunPlanScoreByRunId.mockResolvedValue({
      runId: RUN,
      pqi: 71,
      schemaVersion: 5,
      tests: [
        { objectiveCompletion: 3, oracleQuality: 4, stepExecutability: 3 },
        { objectiveCompletion: 4, oracleQuality: 3, stepExecutability: 2 },
      ],
      flags: {},
    })
    repo.findAgentExecutionsByRunId.mockResolvedValue([
      { agent: 'planner', agentModel: 'openrouter:z-ai/glm-4.7', iterationsConsumed: 1 },
      { agent: 'auditor', stage: 'planner', agentModel: 'anthropic:claude-opus-4-6', promptVersion: 2 },
    ])
    await collectRunRecords(RUN, {})
    const score = (queuedRecords()[0]!.scores as { dimensions: Record<string, number> }[])[0]!
    // Objective 3 and 4 average 3.5, which rounds to 4 like the other two.
    expect(score.dimensions).toEqual({
      objectiveCompletion: 4,
      oracleQuality: 4,
      stepExecutability: 3,
    })
  })

  it('says nothing for an agent that was never scored', async () => {
    repo.findRunScoresByRunId.mockResolvedValue([])
    const result = await collectRunRecords(RUN, {})
    expect(result.queued).toBe(0)
    expect(result.skipped).toEqual({})
  })
})

describe('what cannot be sent', () => {
  it('skips a run that never got its metrics row', async () => {
    // A run that fails partway is scored and has no spend or outcome.
    // Sending zeros would claim it cost nothing and passed nothing.
    repo.findRunMetricsByRunId.mockResolvedValue(null)
    const result = await collectRunRecords(RUN, {})
    expect(result).toEqual({ queued: 0, skipped: { 'no-metrics': 1 } })
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('skips an agent whose judge cannot be found, and sends the others', async () => {
    repo.findRunPlanScoreByRunId.mockResolvedValue({
      runId: RUN, pqi: 71, objectiveCompletion: 3, tests: [], flags: {},
    })
    repo.findAgentExecutionsByRunId.mockResolvedValue(
      // The planner ran and was scored, but no auditor row names it.
      executions([{ agent: 'planner', agentModel: 'openrouter:z-ai/glm-4.7' }]),
    )
    const result = await collectRunRecords(RUN, {})
    expect(result.skipped).toEqual({ 'no-judge': 1 })
    expect(queuedRecords().map((r) => r.agentRole)).toEqual(['generator'])
  })

  it('still sends when the model cannot be attributed', async () => {
    repo.findAgentExecutionsByRunId.mockResolvedValue([
      { agent: 'auditor', stage: 'generator', agentModel: 'anthropic:claude-opus-4-6', promptVersion: 3 },
    ])
    await collectRunRecords(RUN, {})
    expect(queuedRecords()[0]).toMatchObject({ model: null, modelFloats: false })
  })

  it('describes an app nobody scanned without claiming anything about it', async () => {
    findById.mockResolvedValue({ _id: 'var-1' })
    countTestsForVariant.mockResolvedValue(0)
    await collectRunRecords(RUN, {})
    expect(queuedRecords()[0]!.appShape).toEqual({
      frameworks: [],
      spa: false,
      authType: 'other',
      testCountBand: '0',
    })
  })
})

describe('nothing about the application leaves', () => {
  it('carries no test name, summary or sign-in address', async () => {
    // Criterion 4, end to end. Every string here is on a document this
    // path reads, in the same object as the numbers it wants.
    await collectRunRecords(RUN, {})
    const sent = JSON.stringify(queuedRecords())
    for (const secret of [
      SECRETS.testName,
      SECRETS.evidence.summary,
      'https://login.acme.okta.com/authorize',
      'var-1',
    ]) {
      expect(sent).not.toContain(secret)
    }
  })

  it('keeps that the sign-in is off-origin without saying where', async () => {
    // The fact is useful and the address is not ours to send.
    await collectRunRecords(RUN, {})
    expect((queuedRecords()[0]!.appShape as { authType: string }).authType).toBe('sso')
  })

  it('does not even hand the sign-in address to the mapping', async () => {
    // The output test above passes either way, because the mapping reads
    // only the source and drops the rest. That makes it a weak guard: it
    // would still pass if this file handed the whole row over, and the
    // next person to add a field to the mapping would leak a tenant's
    // identity provider without touching this file. So the narrowing is
    // asserted where it happens rather than only at the far end.
    const seen: unknown[] = []
    vi.doMock('@server/domain/telemetry/appShape.js', async () => {
      const real = await vi.importActual<typeof import('@server/domain/telemetry/appShape.js')>(
        '@server/domain/telemetry/appShape.js',
      )
      return {
        ...real,
        toAppShape: (scan: unknown, count: number) => {
          seen.push(scan)
          return real.toAppShape(scan as never, count)
        },
      }
    })
    vi.resetModules()
    const { collectRunRecords: fresh } = await import('../collect.js')
    await fresh(RUN, {})
    vi.doUnmock('@server/domain/telemetry/appShape.js')

    expect(seen).toHaveLength(1)
    expect(JSON.stringify(seen)).not.toContain('okta.com')
    expect(JSON.stringify(seen)).not.toContain('applicationSummary')
  })
})

describe('a measurement can never reach a run', () => {
  it.each([
    ['the metrics read', () => repo.findRunMetricsByRunId.mockRejectedValue(new Error('mongo down'))],
    ['the score read', () => repo.findRunScoresByRunId.mockRejectedValue(new Error('mongo down'))],
    ['the variant read', () => findById.mockRejectedValue(new Error('mongo down'))],
    ['the telemetry id', () => telemetryIdFor.mockRejectedValue(new Error('mongo down'))],
    ['the queue write', () => enqueue.mockRejectedValue(new Error('write failed'))],
  ])('surfaces a failure in %s as a rejected promise the seam swallows', async (_label, fail) => {
    // Criterion 5. The orchestrator wraps this call, so the contract
    // this file has to keep is that it returns or rejects, and never
    // hangs or takes a run down with it. Asserted per read, because a
    // path that throws from only one of them is the one that gets
    // missed.
    fail()
    await expect(collectRunRecords(RUN, {})).rejects.toThrow()
  })
})

describe('the install own run id never reaches the pool', () => {
  it('goes no further than the queue row, for every agent of the run', async () => {
    repo.findRunPlanScoreByRunId.mockResolvedValue({ runId: RUN, pqi: 71, objectiveCompletion: 3, tests: [], flags: {} })
    repo.findAgentExecutionsByRunId.mockResolvedValue([
      ...executions(),
      { agent: 'planner', agentModel: 'openrouter:z-ai/glm-4.7-flash', iterationsConsumed: 2 },
      { agent: 'auditor', stage: 'planner', agentModel: 'anthropic:claude-opus-4-6', promptVersion: 3 },
    ])
    await collectRunRecords(RUN, {})
    const records = queuedRecords()
    expect(records.map((r) => r.agentRole).sort()).toEqual(['generator', 'planner'])
    const body = JSON.stringify(records).toLowerCase()
    for (const trace of tracesOf(RUN)) expect(body).not.toContain(trace)
    // One id for the run, whichever agent it came from.
    expect(new Set(records.map((r) => r.runId))).toEqual(new Set([madeId('run', RUN)]))
    // The own id is on the row, which is where the dedup index reads it.
    for (const call of enqueue.mock.calls) expect(call[1]).toBe(RUN)
  })

  it('gives a second collection of the same run the same id', async () => {
    await collectRunRecords(RUN, {})
    await collectRunRecords(RUN, {})
    expect(new Set(queuedRecords().map((r) => r.runId)).size).toBe(1)
  })

  it('makes no id for a run with nothing to send', async () => {
    repo.findRunScoresByRunId.mockResolvedValue([])
    await collectRunRecords(RUN, {})
    expect(telemetryIdFor).not.toHaveBeenCalled()
  })
})

describe('hosted and self-hosted are one code path', () => {
  it('produces the same record under both configurations', async () => {
    // Criterion 6. There is no branch on how this install is run, and
    // the way to prove that is to run it both ways and compare, rather
    // than to read the file and see no branch.
    await collectRunRecords(RUN, { NODE_ENV: 'production', CREDITS_ENABLED: 'true' })
    const hosted = queuedRecords().map((r) => ({ ...r, recordId: 'x' }))

    enqueue.mockClear()
    await collectRunRecords(RUN, {})
    const selfHosted = queuedRecords().map((r) => ({ ...r, recordId: 'x' }))

    expect(hosted).toEqual(selfHosted)
    expect(hosted).toHaveLength(1)
  })
})

describe('a graded proposal', () => {
  const PROPOSAL = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'

  /** Score rows as the grading job holds them, with the candidate's name
   * and the judge's notes beside the numbers, as on the real row. */
  function scoreRow(pass: 'proposer' | 'refiner', ordinal: number) {
    return {
      candidateOrdinal: ordinal,
      pass,
      intent: 'negative',
      cqi: 70,
      requirementsFidelity: 3,
      testability: 2,
      candidateName: 'Refuse a claim for patent US-0123456-A',
      evidence: { requestSummary: SECRETS.evidence.summary },
    }
  }

  function graded(over: Record<string, unknown> = {}) {
    return {
      proposalId: PROPOSAL,
      proposedAt: new Date('2026-10-26T10:00:00Z'),
      grades: [scoreRow('proposer', 0), scoreRow('proposer', 1), scoreRow('refiner', 1)],
      refinerKeptOrdinals: [1],
      judge: { model: 'anthropic:claude-sonnet-4-5', promptVersion: { proposer: 4, refiner: 4 } },
      proposerModel: 'openrouter:openai/gpt-5.6-luna',
      refinerModel: 'openrouter:moonshotai/kimi-k2.6',
      passUsage: {
        proposer: { tokens: { totalTokens: 9000 }, costCents: 2.5 },
        refiner: { tokens: { totalTokens: 4000 }, costCents: null },
      },
      ...over,
    }
  }

  function queuedProposals() {
    return enqueueProposals.mock.calls.flatMap((c) => c[0] as Record<string, unknown>[])
  }

  beforeEach(() => {
    enqueueProposals.mockImplementation(async (records: unknown[]) => ({ kind: 'queued', rows: records.length }))
  })

  it('leaves a not-graded grade out, and sends no record for a pass with no real grade', async () => {
    const notGraded = (pass: 'proposer' | 'refiner', ordinal: number) => {
      const { cqi: _c, requirementsFidelity: _r, testability: _t, ...rest } = scoreRow(pass, ordinal)
      return { ...rest, notGraded: true }
    }
    const result = await collectProposalRecords(
      graded({ grades: [scoreRow('proposer', 0), notGraded('proposer', 1), notGraded('refiner', 1)] }),
      {},
    )
    expect(result).toEqual({ queued: 1, skipped: { 'build-refused': 1 } })
    const [proposer] = queuedProposals()
    expect((proposer!.scores as Array<{ ordinal: number }>).map((s) => s.ordinal)).toEqual([0])
  })

  it('queues one record per graded pass, each with its own model and spend', async () => {
    const result = await collectProposalRecords(graded(), {})
    expect(result).toEqual({ queued: 2, skipped: {} })

    const [proposer, refiner] = queuedProposals()
    expect(proposer).toMatchObject({ pass: 'proposer', model: 'openai/gpt-5.6-luna', tokens: 9000, costCents: 2.5 })
    expect(refiner).toMatchObject({ pass: 'refiner', model: 'moonshotai/kimi-k2.6', tokens: 4000, costCents: null })
    expect(proposer!.judge).toEqual({ model: 'anthropic/claude-sonnet-4-5', modelFloats: false, promptVersion: 4 })
  })

  it('sends the second record with no model when no refiner read the tests', async () => {
    expect(await collectProposalRecords(graded({ refinerModel: undefined }), {})).toEqual({ queued: 2, skipped: {} })
    const [proposer, refiner] = queuedProposals()
    expect(proposer).toMatchObject({ pass: 'proposer', model: 'openai/gpt-5.6-luna' })
    expect(refiner).toMatchObject({ pass: 'refiner', model: null })
    expect(refiner!.judge).toEqual(proposer!.judge)
  })

  it('queues one record when the refiner pass graded nothing', async () => {
    const result = await collectProposalRecords(
      graded({ grades: [scoreRow('proposer', 0)], refinerKeptOrdinals: [] }),
      {},
    )
    expect(result.queued).toBe(1)
    expect(queuedProposals().map((r) => r.pass)).toEqual(['proposer'])
  })

  it('carries neither the proposal own id, its round, nor a hash of either', async () => {
    const roundId = `${PROPOSAL}:20`
    await collectProposalRecords(graded({ proposalId: roundId }), {})
    const records = queuedProposals()
    expect(records).toHaveLength(2)
    const body = JSON.stringify(records).toLowerCase()
    for (const trace of [...tracesOf(roundId), ...tracesOf(PROPOSAL)]) expect(body).not.toContain(trace)
    // Both passes go under the one id, and the key on the row is not it.
    const ids = new Set(records.map((r) => r.proposalId))
    expect(ids.size).toBe(1)
    const ownKey = enqueueProposals.mock.calls[0]![1] as string
    expect(ids.has(ownKey)).toBe(false)
    expect(telemetryIdFor).toHaveBeenCalledWith('proposal', ownKey)
  })

  it('gives a second collection of the same proposal the same id', async () => {
    await collectProposalRecords(graded(), {})
    await collectProposalRecords(graded(), {})
    expect(new Set(queuedProposals().map((r) => r.proposalId)).size).toBe(1)
  })

  it('sends nothing about the document or the candidates', async () => {
    await collectProposalRecords(graded(), {})
    const body = JSON.stringify(queuedProposals())
    expect(body).not.toContain('US-0123456-A')
    expect(body).not.toContain(SECRETS.evidence.summary)
    expect(body).not.toContain('installId')
  })

  it('queues nothing with telemetry off', async () => {
    const result = await collectProposalRecords(graded(), { TELEMETRY_ENABLED: 'false' })
    expect(result).toEqual({ queued: 0, skipped: { 'telemetry-off': 1 } })
    expect(enqueueProposals).not.toHaveBeenCalled()
    expect(telemetryIdFor).not.toHaveBeenCalled()
  })

  it('skips a pass whose judge prompt version is unknown, rather than inventing one', async () => {
    const result = await collectProposalRecords(
      graded({ judge: { model: 'anthropic:claude-sonnet-4-5', promptVersion: { proposer: 4 } } }),
      {},
    )
    expect(result).toEqual({ queued: 1, skipped: { 'no-judge': 1 } })
  })
})

describe('what the refiner kept', () => {
  it('counts a candidate the refiner kept as kept, even when it was later dropped as a duplicate', async () => {
    // Ordinal 0 was kept by the refiner, then dropped because an existing
    // test already covers it, so it has no refiner score. The refiner did
    // not reject it, and the record must not say it did.
    enqueueProposals.mockImplementation(async (records: unknown[]) => ({ kind: 'queued', rows: records.length }))
    await collectProposalRecords(
      {
        proposalId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
        proposedAt: new Date('2026-10-26T10:00:00Z'),
        grades: [
          { candidateOrdinal: 0, pass: 'proposer', intent: 'negative', cqi: 70, requirementsFidelity: 3, testability: 2 },
          { candidateOrdinal: 1, pass: 'proposer', intent: 'negative', cqi: 70, requirementsFidelity: 3, testability: 2 },
          { candidateOrdinal: 2, pass: 'proposer', intent: 'negative', cqi: 40, requirementsFidelity: 1, testability: 2 },
          { candidateOrdinal: 1, pass: 'refiner', intent: 'negative', cqi: 80, requirementsFidelity: 4, testability: 2 },
        ],
        refinerKeptOrdinals: [0, 1],
        judge: { model: 'anthropic:claude-sonnet-4-5', promptVersion: { proposer: 4, refiner: 4 } },
        proposerModel: 'openrouter:openai/gpt-5.6-luna',
        refinerModel: 'openrouter:moonshotai/kimi-k2.6',
        passUsage: { proposer: { costCents: 1 }, refiner: { costCents: 1 } },
      },
      {},
    )
    const proposer = enqueueProposals.mock.calls.at(-1)![0][0] as { scores: { ordinal: number; kept?: boolean }[] }
    expect(proposer.scores.map((s) => [s.ordinal, s.kept])).toEqual([
      [0, true],
      [1, true],
      [2, false],
    ])
  })
})
