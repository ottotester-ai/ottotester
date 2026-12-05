/**
 * The record the pool stores, and what must never be in it.
 *
 * Two rules carry this file. The first says no emitted field carries a
 * test name, an application summary, a URL, a file path or any tenant
 * identifier, and that a test fails if a new field reaches the record
 * without being allowed. The second says a run with more scores than one
 * body holds sends several parts, exactly one of them carrying totals.
 *
 * The rows this reads from sit beside real application content in the
 * same document: `evidence` is a judge's prose about a customer's app and
 * `testName` is the customer's own words. So the leak this guards is not
 * hypothetical, it is one careless spread away.
 */
import { describe, it, expect } from 'vitest'
import {
  AGENT_ROLES,
  DIMENSIONS_BY_ROLE,
  FLAGS_BY_ROLE,
  MAX_SCORES_PER_RECORD,
  SCHEMA_VERSION,
  buildRunRecords,
  meanAcrossTests,
  toScore,
  wireFlagName,
  WEAK_EXPECT_WIRE_NAME,
  type AgentRole,
  type RunFacts,
  type ScoreRow,
} from '../runRecord.js'
import type { PoolId } from '../telemetryIdRepository.js'

/** Every key the receiver publishes on a record, and nothing else. */
const RECORD_KEYS = [
  'recordId',
  'schemaVersion',
  'ranAt',
  'runId',
  'part',
  'model',
  'modelFloats',
  'agentRole',
  'judge',
  'appShape',
  'agent',
  'outcome',
  'scores',
]

const appShape = {
  frameworks: ['react'] as const,
  spa: true,
  authType: 'form' as const,
  testCountBand: '10-50' as const,
}

const facts = (over: Partial<RunFacts> = {}): RunFacts => ({
  poolRunId: '1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d' as PoolId,
  ranAt: new Date('2026-09-09T10:00:00.000Z'),
  agentRole: 'generator',
  model: { model: 'z-ai/glm-4.7-flash', modelFloats: false },
  judge: { model: 'anthropic/claude-opus-4-6', modelFloats: false, promptVersion: 3 },
  appShape: { ...appShape, frameworks: [...appShape.frameworks] },
  agent: { tokens: 41_000, costCents: 12.5, durationMs: 91_000, iterations: 4 },
  outcome: { testsPassed: 9, testsFailed: 3, scriptsGenerated: 12, testsExecuted: 12 },
  scores: [row()],
  ...over,
})

function row(over: Partial<ScoreRow> = {}): ScoreRow {
  return {
    composite: 82,
    dimensions: {
      behaviorCorrectness: 4,
      assertionQuality: 3,
      flakeResistance: 3,
      locatorStrategy: 4,
      maintainability: 3,
    },
    flags: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false },
    ...over,
  }
}

function unwrap(result: ReturnType<typeof buildRunRecords>) {
  if (!result.ok) throw new Error(`expected records, got ${result.reason}`)
  return result.records
}

describe('the dimension set is the role its own, exactly', () => {
  it.each(AGENT_ROLES)('carries no more and no fewer, for the %s', (role: AgentRole) => {
    // The receiver refuses a set that is not exactly the role's, so a
    // missing one is a 400 rather than a gap.
    const s = toScore(role, { composite: 50, dimensions: {}, flags: {} })
    expect(Object.keys(s.dimensions).sort()).toEqual([...DIMENSIONS_BY_ROLE[role]].sort())
    // By their names on the wire, which the receiver's set uses.
    expect(Object.keys(s.flags).sort()).toEqual(FLAGS_BY_ROLE[role].map(wireFlagName).sort())
  })

  it("does not take another agent's flag, even when the row carries one", () => {
    // The generator's `emptyAssertion` and the healer's
    // `introducedEmptyAssertion` are different measurements. A record
    // carrying the wrong one is refused.
    const s = toScore('generator', {
      composite: 50,
      dimensions: { intentPreservation: 4 },
      flags: { introducedEmptyAssertion: true, testRemovedOrSkipped: true },
    })
    expect(s.flags).not.toHaveProperty('introducedEmptyAssertion')
    expect(s.dimensions).not.toHaveProperty('intentPreservation')
  })

  it('reads a dimension the row does not carry as nought, not as absent', () => {
    const s = toScore('healer', { composite: 40, dimensions: { intentPreservation: 3 }, flags: {} })
    expect(s.dimensions).toEqual({
      intentPreservation: 3,
      repairCorrectness: 0,
      oraclePreservation: 0,
      patchMinimality: 0,
    })
  })
})

describe('an anti-pattern becomes a count', () => {
  it('turns true and false into one and nought', () => {
    const s = toScore('generator', {
      composite: 60,
      dimensions: {},
      flags: { emptyAssertion: true, urlRegexOr: false, silentSkipGuard: true },
    })
    expect(s.flags).toEqual({ emptyAssertion: 1, urlRegexOr: 0, silentSkipGuard: 1 })
  })

  it('keeps a plan-level count as the count it already is', () => {
    const s = toScore('planner', {
      composite: 71,
      dimensions: {},
      flags: { weakExpect: 4, duplicateTestNames: 2 },
    })
    expect(s.flags[WEAK_EXPECT_WIRE_NAME]).toBe(4)
    expect(s.flags.duplicateTestNames).toBe(2)
  })

  // Read from our `weakExpect`, sent under the name the receiver's
  // published set still has, until it accepts `weakExpect` in production.
  it("sends the planner's weak-check count under the receiver's name, and only that", () => {
    const s = toScore('planner', { composite: 50, dimensions: {}, flags: { weakExpect: 3 } })
    expect(s.flags[WEAK_EXPECT_WIRE_NAME]).toBe(3)
    expect('weakExpect' in s.flags).toBe(false)
  })

  it('lets the assertion delta go below zero, because a heal can drop assertions', () => {
    // The one signed flag the contract names. Clamping it at nought
    // would hide exactly the heals worth finding.
    const s = toScore('healer', {
      composite: 55,
      dimensions: {},
      flags: { assertionCountDelta: -3, testRemovedOrSkipped: true },
    })
    expect(s.flags.assertionCountDelta).toBe(-3)
    expect(s.flags.testRemovedOrSkipped).toBe(1)
  })

  it('does not let any other flag go below zero', () => {
    const s = toScore('generator', { composite: 10, dimensions: {}, flags: { emptyAssertion: -5 } })
    expect(s.flags.emptyAssertion).toBe(0)
  })
})

describe('a value the judge left out does not spoil the record', () => {
  it('degrades the one dimension rather than the whole score', () => {
    // The engine's auditor takes the same view: a judge that
    // omits a field must not be able to drop the row.
    const s = toScore('generator', {
      composite: Number.NaN,
      dimensions: { behaviorCorrectness: undefined, assertionQuality: Number.NaN },
      flags: {},
    })
    expect(s.composite).toBe(0)
    expect(s.dimensions.behaviorCorrectness).toBe(0)
    expect(s.dimensions.assertionQuality).toBe(0)
  })

  it('holds a dimension to nought through four and a composite to nought through a hundred', () => {
    const s = toScore('generator', {
      composite: 900,
      dimensions: { behaviorCorrectness: 9, assertionQuality: -2, flakeResistance: 3.6 },
      flags: {},
    })
    expect(s.composite).toBe(100)
    expect(s.dimensions.behaviorCorrectness).toBe(4)
    expect(s.dimensions.assertionQuality).toBe(0)
    expect(s.dimensions.flakeResistance).toBe(4)
  })
})

describe('the planner two per-test dimensions', () => {
  it('averages across the plan the way the composite already does', () => {
    expect(meanAcrossTests([4, 3, 2])).toBe(3)
    expect(meanAcrossTests([4, 3])).toBe(3.5)
  })

  it('counts a missing per-test value as nought rather than spoiling the mean', () => {
    expect(meanAcrossTests([4, undefined, 2])).toBe(2)
  })

  it('scores a plan with no tests at nought rather than dividing by zero', () => {
    expect(meanAcrossTests([])).toBe(0)
  })

  it('rounds the mean to the whole number the receiver wants', () => {
    // The documented loss: 3.4 and 2.6 both arrive as 3. The composite
    // keeps the precision, the breakdown does not.
    const s = toScore('planner', {
      composite: 74,
      dimensions: { objectiveCompletion: 3, oracleQuality: 3.4, stepExecutability: 2.6 },
      flags: {},
    })
    expect(s.dimensions.oracleQuality).toBe(3)
    expect(s.dimensions.stepExecutability).toBe(3)
  })
})

describe('a run that fills more than one body', () => {
  const many = (n: number) => Array.from({ length: n }, () => row())

  it('sends one record when the scores fit', () => {
    const records = unwrap(buildRunRecords(facts({ scores: many(MAX_SCORES_PER_RECORD) })))
    expect(records).toHaveLength(1)
    expect(records[0]!.part).toBe('totals')
    expect(records[0]!.scores).toHaveLength(MAX_SCORES_PER_RECORD)
  })

  it('splits at one more than the cap', () => {
    const records = unwrap(buildRunRecords(facts({ scores: many(MAX_SCORES_PER_RECORD + 1) })))
    expect(records).toHaveLength(2)
    expect(records.map((r) => r.part)).toEqual(['totals', 'scores-only'])
    expect(records[1]!.scores).toHaveLength(1)
  })

  it('carries the totals exactly once, so nothing sums them twice', () => {
    const records = unwrap(buildRunRecords(facts({ scores: many(250) })))
    expect(records).toHaveLength(3)
    expect(records.filter((r) => r.part === 'totals')).toHaveLength(1)
    expect(records.filter((r) => r.agent !== undefined)).toHaveLength(1)
    expect(records.filter((r) => r.outcome !== undefined)).toHaveLength(1)
  })

  it('puts the totals on the first part, so a lost tail keeps the ground truth', () => {
    const records = unwrap(buildRunRecords(facts({ scores: many(150) })))
    expect(records[0]!.part).toBe('totals')
    expect(records[0]!.outcome).toEqual({
      testsPassed: 9,
      testsFailed: 3,
      scriptsGenerated: 12,
      testsExecuted: 12,
    })
  })

  it('leaves the totals off every later part rather than sending an empty one', () => {
    const records = unwrap(buildRunRecords(facts({ scores: many(150) })))
    expect(records[1]).not.toHaveProperty('agent')
    expect(records[1]).not.toHaveProperty('outcome')
  })

  it('shares the run and the role across parts, and never the record id', () => {
    const records = unwrap(buildRunRecords(facts({ scores: many(250) })))
    expect(new Set(records.map((r) => r.runId)).size).toBe(1)
    expect(new Set(records.map((r) => r.agentRole)).size).toBe(1)
    expect(new Set(records.map((r) => r.recordId)).size).toBe(3)
  })

  it('loses no score across the split', () => {
    const records = unwrap(buildRunRecords(facts({ scores: many(203) })))
    expect(records.reduce((n, r) => n + r.scores.length, 0)).toBe(203)
    expect(records.every((r) => r.scores.length >= 1)).toBe(true)
  })
})

describe('when there is no record to build', () => {
  it('says so for an agent that scored nothing, rather than sending spend alone', () => {
    const r = buildRunRecords(facts({ scores: [] }))
    expect(r).toEqual({ ok: false, reason: 'no-scores' })
  })

  it('refuses a floating pin with nothing to pin', () => {
    // The pair the receiver refuses outright. Caught here so it reads as
    // a bug where it happens rather than as a 400 somebody has to work
    // backwards from.
    const r = buildRunRecords(facts({ model: { model: null, modelFloats: true } }))
    expect(r).toEqual({ ok: false, reason: 'model-floats-without-model' })
  })

  it('still sends a record when the model is simply unknown', () => {
    // About five percent of generator runs. Never skipped: it counts
    // toward run and score totals and anti-pattern rates, and is left
    // out of anything per model.
    const records = unwrap(buildRunRecords(facts({ model: { model: null, modelFloats: false } })))
    expect(records[0]!.model).toBeNull()
    expect(records[0]!.modelFloats).toBe(false)
  })
})

describe('nothing outside the published shape reaches the pool', () => {
  it('carries only the published keys', () => {
    const records = unwrap(buildRunRecords(facts()))
    for (const key of Object.keys(records[0]!)) expect(RECORD_KEYS).toContain(key)
  })

  it('carries no persistent id, only the per-run ids', () => {
    // The install-time notice tells a user the record has no persistent
    // identifier. The only ids on a record are per-run (`runId` groups its
    // parts, `recordId` stops a retry being counted twice); the old
    // per-install id is gone, so the notice is true.
    const records = unwrap(buildRunRecords(facts()))
    expect(records[0]!).not.toHaveProperty('installId')
  })

  it('drops a field a BI row grows later', () => {
    // The first rule, and the reason this file reads by name and never
    // copies. A dimension added to the auditor tomorrow reaches this row
    // and must not reach the pool until somebody puts it in the list.
    const s = toScore('generator', {
      composite: 80,
      dimensions: { behaviorCorrectness: 4, aNewDimensionNobodyAllowed: 3 },
      flags: { emptyAssertion: true, aNewFlagNobodyAllowed: 2 },
    })
    expect(s.dimensions).not.toHaveProperty('aNewDimensionNobodyAllowed')
    expect(s.flags).not.toHaveProperty('aNewFlagNobodyAllowed')
  })

  it('cannot carry application content hidden in a row', () => {
    // The rows sit beside a judge's prose about a customer's app and the
    // customer's own test names. Asserted on the serialized record,
    // because that is what actually leaves.
    const secrets = [
      'Search for patent US-0123456-A and confirm the owner',
      'A staff portal for filing immigration benefit requests',
      'https://login.acme-tenant.okta.com/authorize',
      'tests/e2e/acme-portal/search.spec.ts',
    ]
    const records = unwrap(
      buildRunRecords(
        facts({
          scores: [
            {
              composite: 80,
              dimensions: {
                behaviorCorrectness: 4,
                ...Object.fromEntries(secrets.map((s, i) => [`evidence${i}`, s])),
              } as unknown as Record<string, number>,
              flags: Object.fromEntries(secrets.map((s, i) => [`testName${i}`, s])) as unknown as Record<
                string,
                number
              >,
            },
          ],
        }),
      ),
    )
    const sent = JSON.stringify(records)
    for (const secret of secrets) expect(sent).not.toContain(secret)
  })

  it('does not let a field ride along inside the totals', () => {
    // The allowlist has to reach all the way down. Codex found that the
    // agent and outcome objects were handed over whole while every other
    // value was read by name, so anything the caller's object happened
    // to carry would have reached the pool.
    const records = unwrap(
      buildRunRecords(
        facts({
          agent: {
            tokens: 1, costCents: 1, durationMs: 1, iterations: 1,
            phoenixTraceId: 'trace-abc', workspaceId: 'ws-1',
          } as never,
          outcome: {
            testsPassed: 1, testsFailed: 0, scriptsGenerated: 1, testsExecuted: 1,
            failingTestName: 'Search for patent US-0123456-A',
          } as never,
        }),
      ),
    )
    expect(Object.keys(records[0]!.agent!).sort()).toEqual([
      'costCents', 'durationMs', 'iterations', 'tokens',
    ])
    expect(Object.keys(records[0]!.outcome!).sort()).toEqual([
      'scriptsGenerated', 'testsExecuted', 'testsFailed', 'testsPassed',
    ])
    expect(JSON.stringify(records)).not.toContain('US-0123456-A')
    expect(JSON.stringify(records)).not.toContain('ws-1')
  })

  it('states the version the receiver holds it to, and a time it accepts', () => {
    const records = unwrap(buildRunRecords(facts()))
    expect(records[0]!.schemaVersion).toBe(SCHEMA_VERSION)
    expect(records[0]!.ranAt).toBe('2026-09-09T10:00:00.000Z')
  })
})
