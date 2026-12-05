/**
 * Turning a finished run into the records the pool receives, and
 * a graded proposal into its own records (`collectProposalRecords`).
 *
 * This is the piece that reads. Everything under `domain/telemetry/` is
 * a pure shape or a queue; this walks a run's rows, resolves the four
 * things a record needs that no single row carries, and hands finished
 * records to the queue.
 *
 * **Every read goes through the module that owns the collection.** The
 * BI rows come from `getMetricsRepository()`, the variant from the
 * variant repository, the test count from the test-case repository, and
 * whether a supplier resells from the adapter table. None of those
 * models is imported here. That is the one-owner rule, and it matters
 * more than usual on this path: a second query for a score row is a
 * second chance to project a field that must never leave.
 *
 * **Four things the emitter has to resolve, each measured before it was
 * written** (2026-09-09, against every run scored since 2026-07-01: 81
 * generator, 78 planner, 18 healer):
 *
 * The judge comes from the auditor's own execution row. The planner and
 * the healer name theirs on the score; the generator does not, so it is
 * found by run and stage. Nothing was missing on any of the 177 runs.
 *
 * The model comes from the agent's own execution row.
 * `runMetrics.byAgent.<agent>.modelSpec` looks like the obvious source
 * and is the wrong one: it only exists from August 2026, so an emitter
 * reading it would have sent `model: null` for two thirds of this
 * database while looking entirely correct. There is exactly one
 * execution row per run per agent, with no run carrying two.
 *
 * The spend and the outcome come from the run's metrics row, which a run
 * that fails partway never gets. One run in 81 since July is in that
 * state. It is left alone rather than designed around: no metrics, no
 * record, counted as skipped.
 *
 * The app shape comes from `variant.scan`, which is the field's name.
 * The type is `IScanResult` and reading the type's name instead returns
 * undefined for every variant and produces a plausible record saying
 * nothing was detected.
 *
 * **Nothing here throws into a run.** Every failure is a reason on the
 * result. Criterion 5 says a telemetry outage must not fail, slow or
 * alter a run, and the cheapest way to be sure is for this to have no
 * way of doing so.
 *
 * Layer: `application/`. It orchestrates several repositories and owns
 * no entity of its own.
 */
import { getMetricsRepository, planObjectiveSamples } from '@server/infrastructure/bi/mongoMetricsRepository.js'
import * as variantRepository from '@server/domain/variants/variantRepository.js'
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'
import { resellsOtherMakers } from '@server/infrastructure/llm/modelClients.js'
import type { SupplierId } from '@server/infrastructure/llm/modelClients.js'
import { resolveTelemetry } from '@server/domain/telemetry/enabled.js'
import { toPoolModel } from '@server/domain/telemetry/modelName.js'
import { toAppShape, type AppShape } from '@server/domain/telemetry/appShape.js'
import {
  AGENT_ROLES,
  buildRunRecords,
  meanAcrossTests,
  type AgentRole,
  type Judge,
  type RunRecord,
  type ScoreRow,
} from '@server/domain/telemetry/runRecord.js'
import { enqueueProposalRecords, enqueueRunRecords } from '@server/domain/telemetry/outboxRepository.js'
import { telemetryIdFor, type PoolId } from '@server/domain/telemetry/telemetryIdRepository.js'
import {
  buildProposalRecord,
  localProposalKey,
  PROPOSAL_PASSES,
  type CandidateGradeRow,
  type ProposalRecord,
} from '@server/domain/telemetry/proposalRecord.js'

/** Why a run, or one agent's part in it, produced no records. Every one
 * is an ordinary state rather than a fault. */
export type SkipReason =
  | 'telemetry-off'
  | 'no-metrics'
  | 'no-scores'
  | 'no-judge'
  | 'build-refused'

export interface CollectResult {
  /** Records queued, across every agent on the run. */
  queued: number
  /** What was skipped and why, so a caller can log a count rather than
   * a run disappearing without trace. */
  skipped: Partial<Record<SkipReason, number>>
}

/** The engine's own name for the auditor, and the stage it records per
 * scored agent. Read here rather than imported as a type so this file
 * does not depend on the auditor's module shape. */
const AUDITOR_AGENT = 'auditor'

/**
 * Collect and queue every record a finished run owes the pool.
 *
 * The records go under a random id made for this run's telemetry, the same
 * one for every agent, part and repeat collection. The run's own id goes no
 * further than the queue row. The id is looked up only once there is a
 * record to build, so a run with nothing to send leaves none behind.
 *
 * Safe to call twice for the same run: the queue's partial unique index
 * on run, agent and part turns the second call into `already-queued`
 * rather than a duplicate.
 */
export async function collectRunRecords(
  runId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CollectResult> {
  const skipped: Partial<Record<SkipReason, number>> = {}
  const skip = (reason: SkipReason) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1
  }

  if (!resolveTelemetry(env).enabled) {
    skip('telemetry-off')
    return { queued: 0, skipped }
  }

  const metrics = getMetricsRepository()
  const run = await metrics.findRunMetricsByRunId(runId)
  if (!run) {
    // A run that failed partway is scored and has no metrics row. The
    // spend and the outcome have no other source, and inventing zeros
    // would claim the run cost nothing and passed nothing.
    skip('no-metrics')
    return { queued: 0, skipped }
  }

  const executions = await metrics.findAgentExecutionsByRunId(runId)
  const appShape = await resolveAppShape(run.variantId)
  const ranAt = run.completedAt ?? run.startedAt ?? new Date()

  let queued = 0
  let poolRunId: PoolId | undefined

  for (const role of AGENT_ROLES) {
    const scores = await scoresFor(role, runId)
    if (scores.length === 0) continue

    const judge = judgeFor(role, executions)
    if (!judge) {
      // The receiver holds `judge` to a model and a prompt version and
      // takes neither as null, so a record without one cannot be sent.
      // Measured as never happening on a live run; counted rather than
      // assumed away.
      skip('no-judge')
      continue
    }

    const agentRow = run.byAgent?.[role]
    poolRunId ??= await telemetryIdFor('run', runId)
    const built = buildRunRecords({
      poolRunId,
      ranAt,
      agentRole: role,
      model: toPoolModel(modelSpecFor(role, executions), supplierResells),
      judge,
      appShape,
      agent: {
        tokens: whole(agentRow?.totalTokens),
        costCents: atLeastZero(agentRow?.costCents),
        durationMs: whole(agentRow?.durationMs),
        iterations: whole(iterationsFor(role, executions) ?? agentRow?.iters),
      },
      outcome: {
        testsPassed: whole(run.testsPassed),
        testsFailed: whole(run.testsFailed),
        scriptsGenerated: whole(run.testScriptCount),
        testsExecuted: whole(run.testCaseCount),
      },
      scores,
    })

    if (!built.ok) {
      skip('build-refused')
      continue
    }

    const outcome = await enqueueRunRecords(built.records, runId, env)
    if (outcome.kind === 'queued') queued += outcome.rows
  }

  return { queued, skipped }
}

/** A candidate score row as the proposal collector reads it. Only these
 * fields, so the candidate's name and the judge's prose about the
 * document, which sit on the same row, have no way in. */
export interface ProposalGrade {
  candidateOrdinal: number
  pass: string
  intent: string
  /** Absent with the scores when the judge's scores could not be read.
   * Carried through so the builder, the one place that decides what is
   * shared, leaves the grade out. */
  notGraded?: boolean
  cqi?: number
  requirementsFidelity?: number
  testability?: number
}

/** One pass's spend, as the proposing job measured it. */
export interface ProposalPassSpend {
  tokens?: { totalTokens: number }
  costCents: number | null
}

/** Everything one graded proposal hands the collector. */
export interface GradedProposal {
  proposalId: string
  /** When the proposal finished. */
  proposedAt: Date
  grades: readonly ProposalGrade[]
  /** The candidates that survived the refiner, by ordinal. */
  refinerKeptOrdinals: readonly number[]
  judge: { model: string; promptVersion: { proposer?: number; refiner?: number } }
  proposerModel: string
  /** Absent when no refiner read the tests: its record then has no model. */
  refinerModel?: string
  passUsage: { proposer: ProposalPassSpend; refiner: ProposalPassSpend }
}

/**
 * Collect and queue the records one graded proposal owes the pool: one
 * per pass that has grades.
 *
 * Both passes go under one random id made for this proposal, or for one
 * round of a document. The engine's own id, and the key this install finds
 * it by, go no further than the queue row.
 *
 * Every ordinary reason not to send is a count on the result, as for
 * runs. A failure to write the queue is thrown, and the grading job
 * catches it so it never fails a grade.
 */
export async function collectProposalRecords(
  graded: GradedProposal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CollectResult> {
  const skipped: Partial<Record<SkipReason, number>> = {}
  const skip = (reason: SkipReason) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1
  }

  if (!resolveTelemetry(env).enabled) {
    skip('telemetry-off')
    return { queued: 0, skipped }
  }

  const judgeModel = toPoolModel(graded.judge.model, supplierResells)
  const surviving = new Set(graded.refinerKeptOrdinals)
  const records: ProposalRecord[] = []
  const ownKey = localProposalKey(graded.proposalId)
  let poolProposalId: PoolId | undefined

  for (const pass of PROPOSAL_PASSES) {
    const grades: CandidateGradeRow[] = graded.grades
      .filter((g) => g.pass === pass)
      .map((g) => ({
        ordinal: g.candidateOrdinal,
        intent: g.intent,
        ...(g.notGraded ? { notGraded: true } : {}),
        ...(g.cqi !== undefined ? { composite: g.cqi } : {}),
        ...(g.requirementsFidelity !== undefined ? { requirementsFidelity: g.requirementsFidelity } : {}),
        ...(g.testability !== undefined ? { testability: g.testability } : {}),
      }))
    if (grades.length === 0) continue

    // The receiver requires a judge with a model and a prompt version.
    const promptVersion = graded.judge.promptVersion[pass]
    if (judgeModel.model === null || promptVersion === undefined) {
      skip('no-judge')
      continue
    }

    const spend = graded.passUsage[pass]
    poolProposalId ??= await telemetryIdFor('proposal', ownKey)
    const built = buildProposalRecord({
      poolProposalId,
      pass,
      proposedAt: graded.proposedAt,
      model: toPoolModel(pass === 'proposer' ? graded.proposerModel : graded.refinerModel, supplierResells),
      judge: { model: judgeModel.model, modelFloats: judgeModel.modelFloats, promptVersion: whole(promptVersion) },
      tokens: spend.tokens?.totalTokens ?? null,
      costCents: spend.costCents,
      grades,
      survivingOrdinals: surviving,
    })
    if (!built.ok) {
      skip('build-refused')
      continue
    }
    records.push(built.record)
  }

  const outcome = await enqueueProposalRecords(records, ownKey, env)
  return { queued: outcome.kind === 'queued' ? outcome.rows : 0, skipped }
}

/** Whether a supplier sells models it did not make. Wrapped so
 * `toPoolModel` takes a plain predicate and an unknown supplier is a
 * direct one rather than a thrown error: a spec this engine wrote but
 * this table no longer knows is a record worth sending, not a crash. */
function supplierResells(supplier: string): boolean {
  try {
    return resellsOtherMakers(supplier as SupplierId)
  } catch {
    return false
  }
}

/** The auditor execution that graded this agent, with its model and the
 * prompt version it ran. The engine runs a different auditor prompt per
 * stage, so the version means nothing read apart from the role. */
function judgeFor(
  role: AgentRole,
  executions: readonly { agent: string; stage?: string; agentModel?: string; promptVersion?: number }[],
): Judge | null {
  const row = executions.find((e) => e.agent === AUDITOR_AGENT && e.stage === role)
  if (!row?.agentModel) return null

  const model = toPoolModel(row.agentModel, supplierResells)
  // `judge.model` is not nullable at the far end, so a spec that cannot
  // be normalized is the same as no judge at all.
  if (model.model === null) return null

  return {
    model: model.model,
    modelFloats: model.modelFloats,
    promptVersion: whole(row.promptVersion),
  }
}

/** The model the agent itself ran on. */
function modelSpecFor(
  role: AgentRole,
  executions: readonly { agent: string; stage?: string; agentModel?: string }[],
): string | null {
  const row = executions.find((e) => e.agent === role && e.stage === undefined)
  return row?.agentModel ?? executions.find((e) => e.agent === role)?.agentModel ?? null
}

/** How many LLM-call iterations the agent ran. The execution row is the
 * better source because it is per agent and per run; the metrics row's
 * count is the fallback for a run written before it existed. */
function iterationsFor(
  role: AgentRole,
  executions: readonly { agent: string; stage?: string; iterationsConsumed?: number | null }[],
): number | undefined {
  const row = executions.find((e) => e.agent === role && e.stage === undefined)
  return row?.iterationsConsumed ?? undefined
}

/**
 * The scores for one agent, reduced to the numbers the pool takes.
 *
 * Each branch names the fields it reads. Nothing is spread, so a field
 * added to a BI row cannot arrive here, and the rows carry a judge's
 * prose about a customer's app and the customer's own test names in the
 * same document.
 */
async function scoresFor(role: AgentRole, runId: string): Promise<ScoreRow[]> {
  const metrics = getMetricsRepository()

  if (role === 'planner') {
    const plan = await metrics.findRunPlanScoreByRunId(runId)
    if (!plan) return []
    // One score for the planner. Its per-test dimensions are averaged
    // across tests, as `computePqi` averages them. "Covers test
    // objective" keeps its key: the mean of the tests' own scores, or an
    // older plan's one plan-wide score (`planObjectiveSamples`), so the
    // receiver sees no new field.
    const tests = plan.tests ?? []
    return [
      {
        composite: plan.pqi,
        dimensions: {
          objectiveCompletion: meanAcrossTests(planObjectiveSamples(plan)),
          oracleQuality: meanAcrossTests(tests.map((t) => t.oracleQuality)),
          stepExecutability: meanAcrossTests(tests.map((t) => t.stepExecutability)),
        },
        flags: {
          testWithNoExpects: plan.flags?.testWithNoExpects,
          outcomeStepMissingExpect: plan.flags?.outcomeStepMissingExpect,
          weakExpect: plan.flags?.weakExpect,
          duplicateTestNames: plan.flags?.duplicateTestNames,
          missingFixtureForRole: plan.flags?.missingFixtureForRole,
        },
      },
    ]
  }

  if (role === 'generator') {
    const rows = await metrics.findRunScoresByRunId(runId)
    return rows.map((r) => ({
      composite: r.tqi,
      dimensions: {
        behaviorCorrectness: r.behaviorCorrectness,
        assertionQuality: r.assertionQuality,
        flakeResistance: r.flakeResistance,
        locatorStrategy: r.locatorStrategy,
        maintainability: r.maintainability,
      },
      flags: {
        emptyAssertion: r.antiPatterns?.emptyAssertion,
        urlRegexOr: r.antiPatterns?.urlRegexOr,
        silentSkipGuard: r.antiPatterns?.silentSkipGuard,
      },
    }))
  }

  const rows = await metrics.findRunHealScoresByRunId(runId)
  return rows.map((r) => ({
    composite: r.hqi,
    dimensions: {
      intentPreservation: r.intentPreservation,
      repairCorrectness: r.repairCorrectness,
      oraclePreservation: r.oraclePreservation,
      patchMinimality: r.patchMinimality,
    },
    flags: {
      introducedEmptyAssertion: r.deltaFlags?.introducedEmptyAssertion,
      introducedUrlRegexOr: r.deltaFlags?.introducedUrlRegexOr,
      introducedSilentSkipGuard: r.deltaFlags?.introducedSilentSkipGuard,
      testRemovedOrSkipped: r.deltaFlags?.testRemovedOrSkipped,
      assertionCountDelta: r.deltaFlags?.assertionCountDelta,
    },
  }))
}

/**
 * What the app looks like, coarsely.
 *
 * A run with no variant, or a variant that has since been deleted, still
 * sends its scores: the shape is what we know about the app, and knowing
 * nothing is a state the field can express.
 */
async function resolveAppShape(variantId: string | undefined): Promise<AppShape> {
  if (!variantId) return toAppShape(null, 0)

  const variant = await variantRepository.findById(variantId)
  if (!variant) return toAppShape(null, 0)

  const testCount = await testCaseRepo.countTestsForVariant(variantId)
  const scan = variant.scan
  return toAppShape(
    scan
      ? {
          framework: scan.framework,
          renderingType: scan.renderingType,
          authFields: scan.authFields,
          // Only the source. The URL names an identity provider's
          // tenant, which is the thing that must not leave.
          authCandidates: scan.authCandidates?.map((c) => ({ source: c.source })),
          authRequired: scan.authRequired,
        }
      : null,
    testCount,
  )
}

/** A whole number at or above zero, whatever arrived. The receiver holds
 * every count to that, and a run row written years ago may carry
 * anything. */
function whole(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0
  return Math.max(0, Math.round(n))
}

/** Money keeps its decimals; the receiver takes up to four. */
function atLeastZero(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0
  return Math.max(0, n)
}
