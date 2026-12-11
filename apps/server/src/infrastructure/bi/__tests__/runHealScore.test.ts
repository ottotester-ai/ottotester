/**
 * Unit tests for the `runHealScore` repository upsert.
 *
 * Covers `buildRunHealScoreUpdate` — the function that constructs the
 * Mongo update document `writeRunHealScore` passes to `updateOne`.
 * Testing the document construction directly (rather than against a
 * live Mongo) is the same approach the rest of the BI repo takes: the
 * on-the-wire upsert behavior is covered by the unique index defined
 * on the `RunHealScore` schema, while the document shape — which
 * encodes the four upsert pitfalls this codebase has hit — is a pure
 * function and testable in-memory.
 *
 * The three pitfalls these tests lock in:
 *   1. Identity fields (`runId`, `testName`) live in `$setOnInsert`,
 *      never `$set` — they are immutable per-doc identity.
 *   2. Optional fields absent on a retry are `$unset`, not left stale.
 *   3. `_id` / `createdAt` are insert-only and never overwritten.
 */
import { describe, it, expect } from 'vitest'
import {
  buildRunHealScoreUpdate,
  withRunHealScoreFlagDefaults,
  withRunScoreFlagDefaults,
  type RunHealScoreInput,
} from '../mongoMetricsRepository.js'
import type { IRunHealScore } from '@server/db/biModels/RunHealScore.js'
import type { IRunScore } from '@server/db/biModels/RunScore.js'

/** A fully-populated input — every optional field present. */
function fullInput(overrides: Partial<RunHealScoreInput> = {}): RunHealScoreInput {
  return {
    runId: 'run-1',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    variantId: 'var-1',
    testName: 'User can reset password',
    evidence: {
      failureContext: 'Timeout waiting for #balance',
      repairEvidence: 'Root cause was locator brittleness, addressed directly',
      intentEvidence: 'Test exercises password-reset flow before/after the heal',
      oracleEvidence: 'Strongest assertion unchanged: toHaveText("$900")',
      patchEvidence: 'Replaced positional locator with getByRole',
    },
    intentPreservation: 4,
    repairCorrectness: 3,
    oraclePreservation: 4,
    patchMinimality: 3,
    hqi: 84,
    deltaFlags: {
      introducedEmptyAssertion: false,
      introducedUrlRegexOr: false,
      introducedSilentSkipGuard: false,
      introducedWholePageVisible: false,
      introducedCantFail: false,
      introducedCaughtCheck: false,
      introducedSignInPageCheck: false, introducedYesNoCheck: false,
      testRemovedOrSkipped: false,
      assertionCountDelta: 0,
      healedTestPassed: true,
    },
    healedByModel: 'anthropic:claude-3-5-sonnet-20241022',
    healingTokens: { promptTokens: 1200, completionTokens: 340, totalTokens: 1540 },
    healingDurationMs: 9_500,
    // Per-artifact cost stamped at audit time.
    healingCostCents: 200,
    auditorExecutionId: 'exec-9',
    // Soft FK to the TestCase — the id join the Cost report uses.
    testCaseId: 'tc-1',
    // What the Tests page reads: the code this review judged, and the code
    // before the repair.
    scriptFingerprint: 'fp-1',
    testIndex: 1,
    sourceBeforeHeal: 'the code before',
    schemaVersion: 2,
    ...overrides,
  }
}

describe('buildRunHealScoreUpdate', () => {
  it('puts identity fields in $setOnInsert, not $set', () => {
    const doc = buildRunHealScoreUpdate(fullInput()) as {
      $set: Record<string, unknown>
      $setOnInsert: Record<string, unknown>
    }
    // runId + testName are the upsert filter key — immutable identity.
    expect(doc.$setOnInsert.runId).toBe('run-1')
    expect(doc.$setOnInsert.testName).toBe('User can reset password')
    expect(doc.$set.runId).toBeUndefined()
    expect(doc.$set.testName).toBeUndefined()
  })

  it('generates a UUID _id and a createdAt only on insert', () => {
    const doc = buildRunHealScoreUpdate(fullInput()) as {
      $set: Record<string, unknown>
      $setOnInsert: Record<string, unknown>
    }
    expect(doc.$setOnInsert._id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    )
    expect(doc.$setOnInsert.createdAt).toBeInstanceOf(Date)
    // createdAt / _id are insert-only — never re-stamped on update.
    expect(doc.$set._id).toBeUndefined()
    expect(doc.$set.createdAt).toBeUndefined()
  })

  it('places all four dimensions, hqi, evidence, and deltaFlags in $set', () => {
    const doc = buildRunHealScoreUpdate(fullInput()) as { $set: Record<string, unknown> }
    expect(doc.$set.intentPreservation).toBe(4)
    expect(doc.$set.repairCorrectness).toBe(3)
    expect(doc.$set.oraclePreservation).toBe(4)
    expect(doc.$set.patchMinimality).toBe(3)
    expect(doc.$set.hqi).toBe(84)
    expect(doc.$set.evidence).toEqual(fullInput().evidence)
    expect(doc.$set.deltaFlags).toEqual(fullInput().deltaFlags)
    expect(doc.$set.schemaVersion).toBe(2)
  })

  it('sets optional fields when present and emits no $unset', () => {
    const doc = buildRunHealScoreUpdate(fullInput()) as {
      $set: Record<string, unknown>
      $unset?: Record<string, unknown>
    }
    expect(doc.$set.applicationId).toBe('app-1')
    expect(doc.$set.variantId).toBe('var-1')
    expect(doc.$set.healedByModel).toBe('anthropic:claude-3-5-sonnet-20241022')
    expect(doc.$set.healingTokens).toEqual({ promptTokens: 1200, completionTokens: 340, totalTokens: 1540 })
    expect(doc.$set.healingDurationMs).toBe(9_500)
    expect(doc.$set.healingCostCents).toBe(200)
    expect(doc.$set.auditorExecutionId).toBe('exec-9')
    expect(doc.$set.testCaseId).toBe('tc-1')
    expect(doc.$set.scriptFingerprint).toBe('fp-1')
    expect(doc.$set.testIndex).toBe(1)
    expect(doc.$set.sourceBeforeHeal).toBe('the code before')
    // No optional field absent → no $unset clause at all.
    expect(doc.$unset).toBeUndefined()
  })

  it('$unsets every optional field absent on a retry rather than leaving it stale', () => {
    // A retry whose AgentExecution write failed + whose generator
    // attribution / tokens were never threaded: every optional field
    // is absent. They must be $unset so a prior write's values are
    // cleared, not silently inherited.
    const doc = buildRunHealScoreUpdate(
      fullInput({
        applicationId: undefined,
        variantId: undefined,
        healedByModel: undefined,
        healingTokens: undefined,
        healingDurationMs: undefined,
        healingCostCents: undefined,
        auditorExecutionId: undefined,
        testCaseId: undefined,
        scriptFingerprint: undefined,
        testIndex: undefined,
        sourceBeforeHeal: undefined,
      }),
    ) as { $set: Record<string, unknown>; $unset: Record<string, unknown> }
    expect(doc.$unset).toEqual({
      applicationId: '',
      variantId: '',
      healedByModel: '',
      healingTokens: '',
      healingDurationMs: '',
      healingCostCents: '',
      auditorExecutionId: '',
      testCaseId: '',
      scriptFingerprint: '',
      testIndex: '',
      sourceBeforeHeal: '',
    })
    // ...and none of them leaked into $set.
    expect(doc.$set.applicationId).toBeUndefined()
    expect(doc.$set.variantId).toBeUndefined()
    expect(doc.$set.healedByModel).toBeUndefined()
    expect(doc.$set.healingTokens).toBeUndefined()
    expect(doc.$set.healingCostCents).toBeUndefined()
    expect(doc.$set.auditorExecutionId).toBeUndefined()
    expect(doc.$set.testCaseId).toBeUndefined()
  })

  it('omits the $unset clause entirely when no optional field is absent', () => {
    const doc = buildRunHealScoreUpdate(fullInput()) as Record<string, unknown>
    expect('$unset' in doc).toBe(false)
  })
})

// The real-database check of these reads is in
// `scoreFlagDefaults.integration.test.ts`; this pins the fill itself.
describe('flag defaults on lean score reads', () => {
  it('reads a run score saved without wholePageVisible as false, and keeps a stored value', () => {
    const old = { antiPatterns: { emptyAssertion: true, urlRegexOr: false, silentSkipGuard: false } } as unknown as IRunScore
    expect(withRunScoreFlagDefaults(old).antiPatterns).toEqual({
      emptyAssertion: true, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: false, cantFail: false, caughtCheck: false, signInPageCheck: false, yesNoCheck: false,
    })
    const current = { antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: true, cantFail: false, caughtCheck: false, signInPageCheck: false, yesNoCheck: false } } as unknown as IRunScore
    expect(withRunScoreFlagDefaults(current)).toBe(current)
  })

  it('reads a heal score saved without introducedWholePageVisible as false, and keeps a stored value', () => {
    const old = { deltaFlags: { ...fullInput().deltaFlags } } as unknown as IRunHealScore
    delete (old.deltaFlags as Partial<IRunHealScore['deltaFlags']>).introducedWholePageVisible
    expect(withRunHealScoreFlagDefaults(old).deltaFlags.introducedWholePageVisible).toBe(false)
    const current = { deltaFlags: { ...fullInput().deltaFlags, introducedWholePageVisible: true } } as unknown as IRunHealScore
    expect(withRunHealScoreFlagDefaults(current)).toBe(current)
  })
})
