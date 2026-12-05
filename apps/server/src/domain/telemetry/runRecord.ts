/**
 * One agent's measurement of one run, as the pool stores it.
 *
 * The receiver's shape is `RunRecord` in ottocloud's `docs/openapi.yaml`,
 * and that document is what this builds against. It refuses a field
 * outside the shape with a 400 naming it, so everything here is about
 * producing exactly the published set and nothing else.
 *
 * **Nothing is copied wholesale, ever.** Every value is read by name off
 * a row and placed by name into the record. There is no spread, no
 * `Object.assign` and no loop over a row's own keys anywhere in this
 * file, which is what makes the allowlist structural rather than a promise:
 * a field added to `RunScore` tomorrow cannot reach the pool, because
 * nothing here would know to read it. The BI rows carry real application
 * content next to the numbers, so this is the difference between a
 * scrubbed measurement and a leak: `evidence` holds a judge's prose about
 * a customer's app, and `testName` is the customer's own words.
 *
 * **The dimension and flag sets are per agent and closed.** The receiver
 * wants exactly the set the role is scored on, no more and no fewer, and
 * refuses a flag belonging to another agent. Both sets live here as data,
 * so the test can assert the record's keys against the same list the
 * builder reads from rather than a second copy of it.
 *
 * **Booleans become counts.** The engine records the generator's and
 * healer's anti-patterns as true or false per test; the pool counts them.
 * On one test the count is one or nought, so the conversion is exact.
 * `assertionCountDelta` is the exception the contract names: it is
 * already a number and may be negative, because a heal can drop
 * assertions.
 *
 * **The planner's two per-test dimensions are averaged, and that is a
 * loss.** `oracleQuality` and `stepExecutability` are scored per test in
 * the plan, and the pool wants one score for the planner with those two
 * as whole numbers 0 to 4. `computePqi` already averages them the same
 * way to reach the composite, so the mean is the engine's own rule and is
 * reused rather than reinvented. Rounding it to a whole number is the
 * new part, and it makes a plan averaging 3.4 and one averaging 2.6 both
 * report 3. The composite keeps the precision; the dimension breakdown
 * does not. Recorded here because it is invisible in the output.
 *
 * Layer: `domain/`. It reads no database and makes no request; the caller
 * passes what it read, exactly as `appShape.ts` and `modelName.ts` take
 * theirs.
 */
import { randomUUID } from 'node:crypto'
import type { AppShape } from './appShape.js'
import type { PoolModel } from './modelName.js'
import type { PoolId } from './telemetryIdRepository.js'

/** The agents that are scored on a run. The scanner, the auditor and the
 * dedup judge score nothing. The proposer scores plenty and is not here:
 * a candidate score belongs to a proposal rather than a run, so it gets
 * its own shape rather than being bent into this one. */
export const AGENT_ROLES = ['planner', 'generator', 'healer'] as const
export type AgentRole = (typeof AGENT_ROLES)[number]

/** The most scores one body may carry. From the receiver's `maxItems`. */
export const MAX_SCORES_PER_RECORD = 100

/** The version of the shape this builds. The receiver holds it to
 * exactly this and there is deliberately no version 2 yet. */
export const SCHEMA_VERSION = 1

/**
 * The dimensions each agent is scored on.
 *
 * Read as an allowlist in both directions: the builder reads only these
 * keys off a row, and the receiver refuses a record carrying any other.
 */
export const DIMENSIONS_BY_ROLE = {
  planner: ['objectiveCompletion', 'oracleQuality', 'stepExecutability'],
  generator: [
    'behaviorCorrectness',
    'assertionQuality',
    'flakeResistance',
    'locatorStrategy',
    'maintainability',
  ],
  healer: ['intentPreservation', 'repairCorrectness', 'oraclePreservation', 'patchMinimality'],
} as const satisfies Record<AgentRole, readonly string[]>

/**
 * The anti-patterns each agent's auditor counts.
 *
 * One left out counts as zero; one belonging to another agent is
 * refused. So the healer's `introducedEmptyAssertion` and the
 * generator's `emptyAssertion` are different flags and must not be
 * confused, which is why they are listed per role rather than pooled.
 */
export const FLAGS_BY_ROLE = {
  planner: [
    'testWithNoExpects',
    'outcomeStepMissingExpect',
    'weakExpect',
    'duplicateTestNames',
    'missingFixtureForRole',
  ],
  generator: ['emptyAssertion', 'urlRegexOr', 'silentSkipGuard'],
  healer: [
    'introducedEmptyAssertion',
    'introducedUrlRegexOr',
    'introducedSilentSkipGuard',
    'testRemovedOrSkipped',
    'assertionCountDelta',
  ],
} as const satisfies Record<AgentRole, readonly string[]>

/**
 * The planner's weak-check flag as ottocloud's receiver names it today.
 * We call it `weakExpect`; the receiver's published set still has this
 * older name, and a record with a flag outside that set is refused. It
 * stays until ottocloud's receiver accepting `weakExpect` reaches
 * production; then a follow-up sends `weakExpect` and deletes this.
 * Records already queued, and older installs, send this name too.
 */
export const WEAK_EXPECT_WIRE_NAME = 'vacuousExpect'

/** A flag's name on the wire: our name, except where the receiver's
 * published set still has an older one. */
export function wireFlagName(name: string): string {
  return name === 'weakExpect' ? WEAK_EXPECT_WIRE_NAME : name
}

/** The one flag that may be negative: healed assertions minus original
 * ones, so below zero means the heal dropped assertions. Every other
 * flag is a count and cannot go below zero. */
const SIGNED_FLAGS = new Set<string>(['assertionCountDelta'])

/** One scored thing, with the sub-dimensions behind its composite. */
export interface Score {
  composite: number
  dimensions: Record<string, number>
  flags: Record<string, number>
}

/** What the agent spent. On the totals record only. */
export interface AgentTotals {
  tokens: number
  costCents: number
  durationMs: number
  iterations: number
}

/** What actually happened, as opposed to what a judge thought. */
export interface RunOutcome {
  testsPassed: number
  testsFailed: number
  scriptsGenerated: number
  testsExecuted: number
}

/** What scored the run. Never null: without it, one install's 82 and
 * another's 82 are different measurements and nothing says so. */
export interface Judge {
  model: string
  modelFloats: boolean
  promptVersion: number
}

export interface RunRecord {
  recordId: string
  schemaVersion: number
  ranAt: string
  runId: string
  part: 'totals' | 'scores-only'
  model: string | null
  modelFloats: boolean
  agentRole: AgentRole
  judge: Judge
  appShape: AppShape
  agent?: AgentTotals
  outcome?: RunOutcome
  scores: Score[]
}

/**
 * A row as this file is allowed to see it.
 *
 * Deliberately an index of numbers and booleans rather than the BI row's
 * own type. A caller narrowing a `RunScore` down to this cannot pass
 * `evidence` or `testName` through, because they do not fit, so the
 * layer below cannot leak them even by accident.
 */
export interface ScoreRow {
  /** PQI, TQI or HQI. */
  composite: number
  /** The dimensions, by their engine names. A per-test dimension of the
   * planner's is passed as its average across the plan's tests. */
  dimensions: Record<string, number | undefined>
  /** The anti-patterns, as the engine records them: a count for the
   * planner, true or false per test for the other two. */
  flags: Record<string, number | boolean | undefined>
}

/** Everything the builder needs about one agent's part in one run. */
export interface RunFacts {
  /** The random id made for this run's records. Never the run's own id: a
   * `PoolId` can only come from `telemetryIdFor`. */
  poolRunId: PoolId
  /** When the run finished. The receiver refuses more than five minutes
   * into the future. */
  ranAt: Date
  agentRole: AgentRole
  /** The model the agent ran on, already normalized by `toPoolModel`. */
  model: PoolModel
  judge: Judge
  appShape: AppShape
  agent: AgentTotals
  outcome: RunOutcome
  scores: ScoreRow[]
}

/** Why no record could be built. Returned rather than thrown, because
 * every one of these is an ordinary state of a run rather than a fault,
 * and the caller counts them. */
export type NoRecordReason = 'no-scores' | 'model-floats-without-model'

export type BuildResult =
  | { ok: true; records: RunRecord[] }
  | { ok: false; reason: NoRecordReason }

/** Round to a whole number inside a range, however strange the input.
 * A judge that omits a field lets `undefined` reach here, and the
 * engine's own auditor takes the same view: degrade the one value rather
 * than let it spoil the record (`computePqi`). */
function wholeWithin(value: unknown, low: number, high: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0
  return Math.max(low, Math.min(high, Math.round(n)))
}

/** A flag, as a count. True is one, false is nought, a number stays a
 * number. Only `assertionCountDelta` may go below zero. */
function flagCount(name: string, value: unknown): number {
  if (typeof value === 'boolean') return value ? 1 : 0
  const low = SIGNED_FLAGS.has(name) ? Number.MIN_SAFE_INTEGER : 0
  return wholeWithin(value, low, Number.MAX_SAFE_INTEGER)
}

/**
 * One score, holding both sets to the role's own list.
 *
 * Reads only the named keys. A dimension the row does not carry is a
 * zero rather than a missing key, because the receiver wants the set
 * exactly; a flag the row does not carry is also zero, which is what the
 * contract says an omitted flag means.
 */
export function toScore(role: AgentRole, row: ScoreRow): Score {
  const dimensions: Record<string, number> = {}
  for (const name of DIMENSIONS_BY_ROLE[role]) {
    dimensions[name] = wholeWithin(row.dimensions[name], 0, 4)
  }

  const flags: Record<string, number> = {}
  for (const name of FLAGS_BY_ROLE[role]) {
    flags[wireFlagName(name)] = flagCount(name, row.flags[name])
  }

  return { composite: wholeWithin(row.composite, 0, 100), dimensions, flags }
}

/**
 * The mean of a per-test dimension across a plan's tests.
 *
 * The planner scores `oracleQuality` and `stepExecutability` per test and
 * the pool wants one number, so the two have to be collapsed. This is
 * `computePqi`'s rule, which already averages them to reach the
 * composite: a missing or non-finite value counts as nought for that test
 * rather than spoiling the average, and a plan with no tests scores
 * nought rather than dividing by zero.
 *
 * Exported because the caller reads the plan's tests and this is the one
 * place that rule may live.
 */
export function meanAcrossTests(values: readonly (number | undefined)[]): number {
  if (values.length === 0) return 0
  const total = values.reduce<number>(
    (sum, v) => sum + (typeof v === 'number' && Number.isFinite(v) ? v : 0),
    0,
  )
  return total / values.length
}

/**
 * Build the records for one agent's part in one run.
 *
 * A run with more scores than one body holds sends several parts.
 * Exactly one is `totals` and carries what the agent spent and what
 * actually happened; the rest are `scores-only`. They share `runId` and
 * `agentRole`, which is how the receiver puts them back together, and
 * each carries its own `recordId` so a retry of one part cannot duplicate
 * another.
 *
 * The totals go on the first part rather than the last so that a run
 * whose later parts never arrive still contributes its ground truth,
 * which is the part no judge touched.
 *
 * `runId` on a record is the random id made for the run, shared by every
 * record of it. The install's own run id has no way in.
 */
export function buildRunRecords(facts: RunFacts): BuildResult {
  // The receiver wants at least one score per record. An agent that
  // scored nothing has nothing to measure, and sending its spend alone
  // would be a record the pool cannot rank.
  if (facts.scores.length === 0) return { ok: false, reason: 'no-scores' }

  // Refused outright by the receiver, and rightly: nothing that does not
  // exist can float. Caught here so it reads as a builder bug at the
  // point it happens rather than as a 400 somebody works backwards from.
  if (facts.model.model === null && facts.model.modelFloats) {
    return { ok: false, reason: 'model-floats-without-model' }
  }

  const scores = facts.scores.map((row) => toScore(facts.agentRole, row))
  const records: RunRecord[] = []

  for (let i = 0; i < scores.length; i += MAX_SCORES_PER_RECORD) {
    const part = scores.slice(i, i + MAX_SCORES_PER_RECORD)
    const isFirst = i === 0

    records.push({
      recordId: randomUUID(),
      schemaVersion: SCHEMA_VERSION,
      ranAt: facts.ranAt.toISOString(),
      runId: facts.poolRunId,
      part: isFirst ? 'totals' : 'scores-only',
      model: facts.model.model,
      modelFloats: facts.model.modelFloats,
      agentRole: facts.agentRole,
      judge: facts.judge,
      appShape: facts.appShape,
      // Only on the totals part. Repeating them would be counted twice
      // by anything summing spend across an install's records.
      //
      // Rebuilt field by field rather than passed through, so the
      // allowlist reaches all the way down. Handing the caller's own
      // object over would let a field it happened to carry ride along,
      // and the whole claim this file makes is that a record contains
      // exactly the published set. Codex found this in review: every
      // other value here is read by name and these two were not.
      ...(isFirst
        ? {
            agent: {
              tokens: facts.agent.tokens,
              costCents: facts.agent.costCents,
              durationMs: facts.agent.durationMs,
              iterations: facts.agent.iterations,
            },
            outcome: {
              testsPassed: facts.outcome.testsPassed,
              testsFailed: facts.outcome.testsFailed,
              scriptsGenerated: facts.outcome.scriptsGenerated,
              testsExecuted: facts.outcome.testsExecuted,
            },
          }
        : {}),
      scores: part,
    })
  }

  return { ok: true, records }
}
