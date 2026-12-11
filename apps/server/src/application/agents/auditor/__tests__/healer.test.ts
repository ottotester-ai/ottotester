/**
 * Healer-stage auditor — unit + integration tests.
 *
 * Three layers, mirroring `generator.test.ts` / `planner.test.ts`:
 *   - `applyHealerCaps` — each ADR 0014 §6 cap fires.
 *   - `computeHqi` — the integer-weighted composite (a plain
 *     fixed-weight sum, no N/A reweighting) and the load-bearing
 *     composite cap (oraclePreservation ≤ 1 → HQI ≤ 25).
 *   - `auditHealerBatch` — mocks the three outbound seams (`callLlm`,
 *     observability provider, metrics repository) and exercises the
 *     batch end-to-end: gating, happy-path persistence + Phoenix
 *     mirror, AgentExecution FK stamping, resilience.
 *
 * `vi.mock` runs at file scope, because the AI SDK's ESM exports can't
 * be spied with `vi.spyOn`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { registerActiveBearers } from '@server/infrastructure/observability/redaction.js'
import { fingerprintScriptSource } from '@server/domain/testScripts/scriptFingerprint.js'
import { withoutUntrustedRule } from '../../prompts/__tests__/_untrustedRule.js'

const hoisted = vi.hoisted(() => ({
  callLlmMock: vi.fn(),
  recordScoreMock: vi.fn(),
  getProviderMock: vi.fn(),
  writeRunHealScoreMock: vi.fn(),
  listModelPricingMock: vi.fn(),
  writeAgentExecutionMock: vi.fn(),
}))

// Spread the real module: `pricing.ts` imports `parseModelSpec` from this
// same barrel, and a mock exporting only `callLlm` leaves it undefined — every
// cost would silently land in the parse-failure branch as "no rate card".
vi.mock('@server/infrastructure/llm/index.js', async () => ({
  ...(await vi.importActual<typeof import('@server/infrastructure/llm/index.js')>(
    '@server/infrastructure/llm/index.js',
  )),
  callLlm: hoisted.callLlmMock,
}))

vi.mock('@server/infrastructure/observability/index.js', () => ({
  getProvider: hoisted.getProviderMock,
}))

vi.mock('@server/infrastructure/bi/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/bi/index.js')>(
    '@server/infrastructure/bi/index.js',
  )
  return {
    ...actual,
    getMetricsRepository: () => ({
      writeRunHealScore: hoisted.writeRunHealScoreMock,
      listModelPricing: hoisted.listModelPricingMock,
      findRunHealScoresByRunId: vi.fn(async () => []),
      findRunHealScores: vi.fn(async () => []),
      writeRunScores: vi.fn(),
      writeRunScore: vi.fn(),
      writeRunPlanScore: vi.fn(),
      writeAgentExecution: hoisted.writeAgentExecutionMock,
      findAgentExecutionsByRunId: vi.fn(async () => []),
    }),
  }
})

import {
  auditHealerBatch,
  applyHealerCaps,
  healerCapReasons,
  computeHqi,
  withConformanceEvidence,
  flattenHealerResultToDimensions,
  HQI_WEIGHTS,
  type AuditHealerResult,
  type AuditableHeal,
  type CappedHealerScores,
} from '@server/application/agents/auditor/index.js'
import type { RunHealScoreDeltaFlags } from '@server/db/biModels/RunHealScore.js'

// ── Fixtures ──────────────────────────────────────────────────────

const cleanFlags: RunHealScoreDeltaFlags = {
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
}

const sampleEvidence = {
  failureContext: 'Locator resolved to 0 elements on the submit button.',
  repairEvidence: 'Root cause was a brittle CSS selector; the heal swapped it for getByRole.',
  intentEvidence: 'Both versions test the fund-transfer flow.',
  oracleEvidence: 'Strongest assertion unchanged: balance toHaveText $900.',
  patchEvidence: 'Replaced a CSS selector with getByRole.',
  // Null by default — the sample heal's re-run passed.
  postHealFailureDiagnosis: null,
}

function resultOf(overrides: Partial<AuditHealerResult> = {}): AuditHealerResult {
  return {
    evidence: sampleEvidence,
    intentPreservation: 3,
    repairCorrectness: 4,
    oraclePreservation: 3,
    patchMinimality: 3,
    ...overrides,
  }
}

function cappedOf(overrides: Partial<CappedHealerScores> = {}): CappedHealerScores {
  return {
    intentPreservation: 4,
    repairCorrectness: 4,
    oraclePreservation: 4,
    patchMinimality: 4,
    ...overrides,
  }
}

function llmReturns(result: AuditHealerResult) {
  return {
    toolCalls: [{ toolName: 'submitAudit', args: result }],
    text: '',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  }
}

const sampleHeal: AuditableHeal = {
  testName: 'user can transfer funds',
  originalSource: "test('user can transfer funds', async () => { await expect(x).toBe(1) })",
  healedSource: "test('user can transfer funds', async () => { await expect(x).toBe(2) })",
  failure: { error: 'locator resolved to 0 elements' },
  healedTestPassed: true,
}

const sampleCtx = { runId: 'run-1', workspaceId: 'ws-1', orgId: 'org-test', applicationId: 'app-1', variantId: 'var-1' }

// ── HQI_WEIGHTS ───────────────────────────────────────────────────

describe('HQI_WEIGHTS', () => {
  it('sums to 100', () => {
    const total =
      HQI_WEIGHTS.repairCorrectness +
      HQI_WEIGHTS.oraclePreservation +
      HQI_WEIGHTS.intentPreservation +
      HQI_WEIGHTS.patchMinimality
    expect(total).toBe(100)
  })

  it('matches the ADR 0014 weight table (4 dimensions)', () => {
    expect(HQI_WEIGHTS.repairCorrectness).toBe(35)
    expect(HQI_WEIGHTS.oraclePreservation).toBe(30)
    expect(HQI_WEIGHTS.intentPreservation).toBe(25)
    expect(HQI_WEIGHTS.patchMinimality).toBe(10)
  })
})

// ── applyHealerCaps ───────────────────────────────────────────────

describe('healerCapReasons', () => {
  const miss = { oracleConformance: { missingKinds: ['visible'], checkedKinds: ['visible'] } }
  it('names each cap that sets Checks not weakened, and nothing when none applies', () => {
    expect(healerCapReasons(cleanFlags, 4)).toEqual({})
    expect(healerCapReasons({ ...cleanFlags, testRemovedOrSkipped: true }, 4).oraclePreservation).toBe('The repair removed or skipped the test.')
    expect(healerCapReasons({ ...cleanFlags, introducedEmptyAssertion: true }, 4).oraclePreservation).toBe('The repair added a check that checks nothing.')
    expect(healerCapReasons({ ...cleanFlags, introducedSilentSkipGuard: true }, 4).oraclePreservation).toBe('The repair lets a step skip itself when what it needs is missing.')
    expect(healerCapReasons({ ...cleanFlags, ...miss }, 4).oraclePreservation).toBe('The repair removed a check the plan asks for.')
    expect(healerCapReasons({ ...cleanFlags, ...miss }, 3).oraclePreservation).toBe('The script has no check of a kind its plan asks for.')
  })

  it('names the cap that sets the lowest score first, as applyHealerCaps applies them', () => {
    expect(healerCapReasons({ ...cleanFlags, ...miss, introducedSilentSkipGuard: true, introducedEmptyAssertion: true }, 4).oraclePreservation).toBe('The repair added a check that checks nothing.')
    expect(healerCapReasons({ ...cleanFlags, ...miss, introducedSilentSkipGuard: true }, 4).oraclePreservation).toBe('The repair lets a step skip itself when what it needs is missing.')
  })

  it('names the caps on Fixes the real cause and Covers test objective, each under its own score', () => {
    expect(healerCapReasons({ ...cleanFlags, healedTestPassed: false, introducedUrlRegexOr: true, testRemovedOrSkipped: true }, 4)).toEqual({
      repairCorrectness: 'The test still failed after the repair.',
      oraclePreservation: 'The repair removed or skipped the test.',
      intentPreservation: 'The repair added a URL check that accepts other addresses.',
    })
  })

  it('says nothing of the re-run when the row never saved it', () => {
    const { healedTestPassed: _, ...older } = cleanFlags
    expect(healerCapReasons(older as RunHealScoreDeltaFlags, 4)).toEqual({})
  })

  it('gives a reason for exactly the scores applyHealerCaps lowers', () => {
    const top = resultOf({ intentPreservation: 4, repairCorrectness: 4, oraclePreservation: 4, patchMinimality: 4 })
    const cases: Array<Partial<RunHealScoreDeltaFlags>> = [
      {}, { healedTestPassed: false }, { introducedUrlRegexOr: true }, { testRemovedOrSkipped: true }, { introducedEmptyAssertion: true },
      { introducedSilentSkipGuard: true }, miss, { healedTestPassed: false, introducedUrlRegexOr: true, ...miss },
    ]
    for (const c of cases) {
      const flags = { ...cleanFlags, ...c }
      const capped = applyHealerCaps(top, flags) as unknown as Record<string, number>
      const lowered = Object.keys(capped).filter(k => capped[k] !== (top as unknown as Record<string, number>)[k]).sort()
      expect(Object.keys(healerCapReasons(flags, 4)).sort()).toEqual(lowered)
    }
  })
})

describe('applyHealerCaps', () => {
  it('does not touch scores when no flag fires', () => {
    const capped = applyHealerCaps(resultOf(), cleanFlags)
    expect(capped.oraclePreservation).toBe(3)
    expect(capped.intentPreservation).toBe(3)
  })

  it('caps oraclePreservation to 0 on testRemovedOrSkipped', () => {
    const capped = applyHealerCaps(
      resultOf({ oraclePreservation: 4 }),
      { ...cleanFlags, testRemovedOrSkipped: true },
    )
    expect(capped.oraclePreservation).toBe(0)
  })

  it('caps oraclePreservation to 0 on introducedEmptyAssertion', () => {
    const capped = applyHealerCaps(
      resultOf({ oraclePreservation: 4 }),
      { ...cleanFlags, introducedEmptyAssertion: true },
    )
    expect(capped.oraclePreservation).toBe(0)
  })

  it('caps oraclePreservation to ≤ 1 on introducedSilentSkipGuard', () => {
    const capped = applyHealerCaps(
      resultOf({ oraclePreservation: 4 }),
      { ...cleanFlags, introducedSilentSkipGuard: true },
    )
    expect(capped.oraclePreservation).toBe(1)
  })

  it('caps intentPreservation to ≤ 1 on introducedUrlRegexOr', () => {
    const capped = applyHealerCaps(
      resultOf({ intentPreservation: 4 }),
      { ...cleanFlags, introducedUrlRegexOr: true },
    )
    expect(capped.intentPreservation).toBe(1)
  })

  it('caps repairCorrectness to 0 when the healed test still fails', () => {
    const capped = applyHealerCaps(
      resultOf({ repairCorrectness: 4 }),
      { ...cleanFlags, healedTestPassed: false },
    )
    expect(capped.repairCorrectness).toBe(0)
  })

  it('leaves repairCorrectness untouched when the healed test passed', () => {
    const capped = applyHealerCaps(resultOf({ repairCorrectness: 3 }), cleanFlags)
    expect(capped.repairCorrectness).toBe(3)
  })

  it('the =0 cap wins over the ≤1 cap when a heal trips both', () => {
    const capped = applyHealerCaps(
      resultOf({ oraclePreservation: 4 }),
      { ...cleanFlags, introducedEmptyAssertion: true, introducedSilentSkipGuard: true },
    )
    expect(capped.oraclePreservation).toBe(0)
  })

  it('caps oraclePreservation to ≤ 1 on an oracle-conformance miss', () => {
    const capped = applyHealerCaps(
      resultOf({ oraclePreservation: 4 }),
      {
        ...cleanFlags,
        oracleConformance: { missingKinds: ['text_equals'], checkedKinds: ['text_equals', 'visible'] },
      },
    )
    expect(capped.oraclePreservation).toBe(1)
  })

  it('does NOT cap oraclePreservation when the conformance check found no miss', () => {
    const capped = applyHealerCaps(
      resultOf({ oraclePreservation: 3 }),
      {
        ...cleanFlags,
        oracleConformance: { missingKinds: [], checkedKinds: ['visible'] },
      },
    )
    expect(capped.oraclePreservation).toBe(3)
  })

  it('does NOT cap oraclePreservation when no conformance check ran (plan-less heal)', () => {
    // `oracleConformance` absent — a plan-less or older heal is never
    // penalized by the conformance guard.
    const capped = applyHealerCaps(resultOf({ oraclePreservation: 3 }), cleanFlags)
    expect(capped.oraclePreservation).toBe(3)
  })

  it('the conformance cap composes with the =0 cap — a heal tripping both lands at 0', () => {
    const capped = applyHealerCaps(
      resultOf({ oraclePreservation: 4 }),
      {
        ...cleanFlags,
        introducedEmptyAssertion: true,
        oracleConformance: { missingKinds: ['visible'], checkedKinds: ['visible'] },
      },
    )
    expect(capped.oraclePreservation).toBe(0)
  })
})

// ── withConformanceEvidence ───────────────────────────────────────

describe('withConformanceEvidence', () => {
  it('appends a conformance note to oracleEvidence on a miss', () => {
    const out = withConformanceEvidence(sampleEvidence, {
      missingKinds: ['text_equals', 'visible'],
      checkedKinds: ['text_equals', 'visible', 'url_matches'],
    })
    expect(out.oracleEvidence).toContain('Oracle-conformance guard')
    expect(out.oracleEvidence).toContain('text_equals, visible')
    expect(out.oracleEvidence).toContain('2 of 3')
    // The judge's original prose is preserved, not replaced.
    expect(out.oracleEvidence).toContain(sampleEvidence.oracleEvidence)
    // Other evidence fields are untouched.
    expect(out.failureContext).toBe(sampleEvidence.failureContext)
  })

  it('leaves evidence verbatim when the heal was conformant (no missing kinds)', () => {
    const out = withConformanceEvidence(sampleEvidence, {
      missingKinds: [],
      checkedKinds: ['visible'],
    })
    expect(out.oracleEvidence).toBe(sampleEvidence.oracleEvidence)
  })

  it('leaves evidence verbatim when no conformance check ran (undefined)', () => {
    const out = withConformanceEvidence(sampleEvidence, undefined)
    expect(out.oracleEvidence).toBe(sampleEvidence.oracleEvidence)
  })
})

// ── computeHqi ────────────────────────────────────────────────────

describe('computeHqi — weighted composite', () => {
  it('returns 100 for a perfect heal (4 across all dimensions)', () => {
    expect(computeHqi(cappedOf())).toBe(100)
  })

  it('returns 0 for a zero-across-the-board heal', () => {
    expect(computeHqi(cappedOf({
      intentPreservation: 0, repairCorrectness: 0, oraclePreservation: 0,
      patchMinimality: 0,
    }))).toBe(0)
  })

  it('computes the weighted sum with integer math', () => {
    // intent 3, repair 4, oracle 3, patch 3.
    // Σ = 25*3 + 35*4 + 30*3 + 10*3 = 75+140+90+30 = 335.
    // 335 * 25 / 100 = 83.75 → round → 84.
    expect(computeHqi(cappedOf({
      intentPreservation: 3, repairCorrectness: 4, oraclePreservation: 3,
      patchMinimality: 3,
    }))).toBe(84)
  })
})

describe('computeHqi — composite cap (oraclePreservation ≤ 1 → HQI ≤ 25)', () => {
  it('caps HQI at 25 when oraclePreservation is 1 and everything else is perfect', () => {
    // Uncapped: Σ = 25*4 + 35*4 + 30*1 + 10*4 = 100+140+30+40 = 310.
    // 310 * 25 / 100 = 77.5 → 78. Composite cap clamps it to 25.
    expect(computeHqi(cappedOf({ oraclePreservation: 1 }))).toBe(25)
  })

  it('caps HQI at 25 when oraclePreservation is 0', () => {
    expect(computeHqi(cappedOf({ oraclePreservation: 0 }))).toBe(25)
  })

  it('does NOT cap when oraclePreservation is 2 or higher', () => {
    // oracle 2, all else 4: Σ = 25*4 + 35*4 + 30*2 + 10*4 = 100+140+60+40 = 340.
    // 340 * 25 / 100 = 85.
    expect(computeHqi(cappedOf({ oraclePreservation: 2 }))).toBe(85)
  })

  it('a heal-by-deletion lands well under the no-cap weighted sum', () => {
    // The load-bearing case: a heal that guts the oracle but is
    // otherwise perfect. Without the cap this floats high; with it,
    // it reads as the failure it is.
    const gutted = cappedOf({ oraclePreservation: 0 })
    expect(computeHqi(gutted)).toBe(25)
    // Sanity: the uncapped weighted sum would have been far higher.
    const uncapped = Math.round(
      ((25 * 4 + 35 * 4 + 30 * 0 + 10 * 4) * 25) / 100,
    )
    expect(uncapped).toBe(70)
  })
})

// ── flattenHealerResultToDimensions ───────────────────────────────

describe('flattenHealerResultToDimensions — score names + counts', () => {
  it('emits the HQI composite + capped dimensions + delta flags', () => {
    const capped = cappedOf()
    const scores = flattenHealerResultToDimensions(
      'user can transfer funds', resultOf(), capped, cleanFlags, 88, 0,
    )
    const names = scores.map(s => s.name)
    expect(names).toContain('auditor.healer.user-can-transfer-funds.hqi')
    expect(names).toContain('auditor.healer.user-can-transfer-funds.intentPreservation')
    expect(names).toContain('auditor.healer.user-can-transfer-funds.repairCorrectness')
    expect(names).toContain('auditor.healer.user-can-transfer-funds.oraclePreservation')
    expect(names).toContain('auditor.healer.user-can-transfer-funds.patchMinimality')
    // No `robustnessImprovement` row (the dimension was removed).
    expect(names).not.toContain('auditor.healer.user-can-transfer-funds.robustnessImprovement')
    expect(names).toContain('auditor.healer.user-can-transfer-funds.introducedEmptyAssertion')
    expect(names).toContain('auditor.healer.user-can-transfer-funds.introducedUrlRegexOr')
    expect(names).toContain('auditor.healer.user-can-transfer-funds.introducedSilentSkipGuard')
    expect(names).toContain('auditor.healer.user-can-transfer-funds.testRemovedOrSkipped')
    expect(names).toContain('auditor.healer.user-can-transfer-funds.assertionCountDelta')
    expect(names).toContain('auditor.healer.user-can-transfer-funds.healedTestPassed')
  })

  it('attaches the evidence summary as the HQI comment', () => {
    const scores = flattenHealerResultToDimensions(
      't', resultOf(), cappedOf(), cleanFlags, 100, 0,
    )
    const hqi = scores.find(s => s.name.endsWith('.hqi'))
    expect(hqi?.comment).toContain('Failure context: Locator resolved')
    expect(hqi?.comment).toContain('Oracle evidence:')
  })

  it('encodes delta flags as 0/1 and carries assertionCountDelta verbatim', () => {
    const flags: RunHealScoreDeltaFlags = {
      introducedEmptyAssertion: true,
      introducedUrlRegexOr: false,
      introducedSilentSkipGuard: true,
      introducedWholePageVisible: true,
      introducedCantFail: false,
      introducedCaughtCheck: false,
      introducedSignInPageCheck: false, introducedYesNoCheck: false,
      testRemovedOrSkipped: false,
      assertionCountDelta: -3,
      healedTestPassed: false,
    }
    const scores = flattenHealerResultToDimensions('t', resultOf(), cappedOf(), flags, 25, 0)
    const get = (n: string) => scores.find(s => s.name === `auditor.healer.t.${n}`)?.value
    expect(get('introducedEmptyAssertion')).toBe(1)
    expect(get('introducedUrlRegexOr')).toBe(0)
    expect(get('introducedSilentSkipGuard')).toBe(1)
    expect(get('introducedWholePageVisible')).toBe(1)
    expect(get('introducedYesNoCheck')).toBe(0)
    expect(get('assertionCountDelta')).toBe(-3)
    expect(get('healedTestPassed')).toBe(0)
  })

  it('uses the test-{idx} slug fallback when the name slugifies to empty', () => {
    const scores = flattenHealerResultToDimensions('!!!', resultOf(), cappedOf(), cleanFlags, 100, 2)
    expect(scores[0].name).toBe('auditor.healer.test-2.hqi')
  })
})

// ── auditHealerBatch ──────────────────────────────────────────────

const originalEnv = { ...process.env }

beforeEach(() => {
  hoisted.callLlmMock.mockReset()
  hoisted.recordScoreMock.mockReset()
  hoisted.getProviderMock.mockReset()
  hoisted.writeRunHealScoreMock.mockReset()
  hoisted.writeRunHealScoreMock.mockResolvedValue(undefined)
  hoisted.listModelPricingMock.mockReset()
  hoisted.listModelPricingMock.mockResolvedValue([])
  hoisted.writeAgentExecutionMock.mockReset()
  hoisted.writeAgentExecutionMock.mockResolvedValue({
    _id: 'heal-auditor-exec-1', runId: 'run-1', agent: 'auditor', stage: 'healer',
  })
  hoisted.getProviderMock.mockReturnValue({
    enabled: true,
    recordScore: hoisted.recordScoreMock,
  })
  delete process.env.AUDITOR_ENABLED
  delete process.env.AUDITOR_MODEL
  delete process.env.AUDITOR_TEMPERATURE
})

afterEach(() => {
  process.env = { ...originalEnv }
})

describe('auditHealerBatch — gating', () => {
  it('is a no-op on empty input', async () => {
    await auditHealerBatch(sampleCtx, [])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
    expect(hoisted.writeRunHealScoreMock).not.toHaveBeenCalled()
  })

  it('short-circuits BEFORE any LLM call when AUDITOR_ENABLED=false', async () => {
    process.env.AUDITOR_ENABLED = 'false'
    await auditHealerBatch(sampleCtx, [sampleHeal])
    expect(hoisted.callLlmMock).not.toHaveBeenCalled()
    expect(hoisted.writeRunHealScoreMock).not.toHaveBeenCalled()
  })

  it('runs when AUDITOR_ENABLED is unset (default-on)', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))
    await auditHealerBatch(sampleCtx, [sampleHeal])
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
  })
})

describe('auditHealerBatch — an unreadable score', () => {
  it('saves no repair review and sends no scores to the trace', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf({ oraclePreservation: undefined as never })))
    await auditHealerBatch(sampleCtx, [sampleHeal])
    expect(hoisted.writeRunHealScoreMock).not.toHaveBeenCalled()
    const names = hoisted.recordScoreMock.mock.calls.map(c => c[0].name as string)
    expect(names.some(n => n.includes('oraclePreservation'))).toBe(false)
  })
})

describe('auditHealerBatch — happy path', () => {
  it('writes RunHealScore + posts the Phoenix mirror', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))

    await auditHealerBatch(sampleCtx, [sampleHeal])

    expect(hoisted.writeRunHealScoreMock).toHaveBeenCalledTimes(1)
    const input = hoisted.writeRunHealScoreMock.mock.calls[0][0]
    expect(input.runId).toBe('run-1')
    expect(input.workspaceId).toBe('ws-1')
    expect(input.testName).toBe('user can transfer funds')
    expect(input.hqi).toBeGreaterThan(0)
    expect(input.evidence.failureContext).toContain('Locator resolved')
    expect(input.deltaFlags).toBeDefined()
    expect(input.schemaVersion).toBe(4)

    // Phoenix mirror fired
    expect(hoisted.recordScoreMock).toHaveBeenCalled()
    const names = hoisted.recordScoreMock.mock.calls.map(c => c[0].name)
    expect(names).toContain('auditor.healer.user-can-transfer-funds.hqi')
  })

  it('threads the AuditableHeal testCaseId onto the written score', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))
    await auditHealerBatch(sampleCtx, [{ ...sampleHeal, testCaseId: 'tc-42' }])
    const input = hoisted.writeRunHealScoreMock.mock.calls[0][0]
    expect(input.testCaseId).toBe('tc-42')
  })

  it('writes no testCaseId when the heal carries none', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))
    await auditHealerBatch(sampleCtx, [sampleHeal])
    const input = hoisted.writeRunHealScoreMock.mock.calls[0][0]
    expect(input.testCaseId).toBeUndefined()
  })

  it('persists the CAPPED dimension scores and the capped HQI', async () => {
    // The heal introduced an empty assertion — oraclePreservation must
    // persist as 0 (capped) even though the LLM said 4, and HQI must
    // be composite-capped to ≤ 25.
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf({
      oraclePreservation: 4, intentPreservation: 4, repairCorrectness: 4,
      patchMinimality: 4,
    })))
    const guttingHeal: AuditableHeal = {
      ...sampleHeal,
      // Healed source carries a bare expect the original lacks.
      originalSource: "test('user can transfer funds', async () => { await expect(x).toBe(1) })",
      healedSource: "test('user can transfer funds', async () => { await expect(x) })",
    }

    await auditHealerBatch(sampleCtx, [guttingHeal])

    const input = hoisted.writeRunHealScoreMock.mock.calls[0][0]
    expect(input.deltaFlags.introducedEmptyAssertion).toBe(true)
    expect(input.oraclePreservation).toBe(0)
    expect(input.hqi).toBeLessThanOrEqual(25)
  })

  it('passes healedByModel + healingTokens through onto the RunHealScore row', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))

    await auditHealerBatch(sampleCtx, [{
      ...sampleHeal,
      healedByModel: 'anthropic:claude-3-5-sonnet-20241022',
      healingTokens: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
    }])

    const input = hoisted.writeRunHealScoreMock.mock.calls[0][0]
    expect(input.healedByModel).toBe('anthropic:claude-3-5-sonnet-20241022')
    expect(input.healingTokens.totalTokens).toBe(150)
  })

  it('uses the heal-quality agent label for telemetry', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))
    await auditHealerBatch(sampleCtx, [sampleHeal])
    const callOpts = hoisted.callLlmMock.mock.calls[0][0]
    expect(callOpts.agent).toBe('agent:auditor:heal-quality')
    expect(callOpts.toolChoice).toEqual({ toolName: 'submitAudit' })
  })

  it('renders the post-heal-failure section into the judge prompt on a failed re-run', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(
      llmReturns(resultOf({
        repairCorrectness: 0,
        evidence: { ...sampleEvidence, postHealFailureDiagnosis: 'The heal masked a deeper timing issue.' },
      })),
    )

    await auditHealerBatch(sampleCtx, [{
      ...sampleHeal,
      healedTestPassed: false,
      postHealFailure: {
        error: 'TimeoutError: locator.click on #confirm',
        failedLine: 9,
        failedSelector: '#confirm',
      },
    }])

    // The post-heal failure reaches the LLM's user prompt.
    const userPrompt = hoisted.callLlmMock.mock.calls[0][0].userPrompt
    expect(userPrompt).toContain('## Post-heal re-run failure')
    expect(userPrompt).toContain('TimeoutError: locator.click on #confirm')

    // The judge's diagnosis persists onto the canonical RunHealScore.
    const input = hoisted.writeRunHealScoreMock.mock.calls[0][0]
    expect(input.evidence.postHealFailureDiagnosis).toBe('The heal masked a deeper timing issue.')
  })

  it('omits the post-heal-failure section from the prompt when the re-run passed', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))

    await auditHealerBatch(sampleCtx, [sampleHeal]) // no postHealFailure

    const userPrompt = hoisted.callLlmMock.mock.calls[0][0].userPrompt
    expect(userPrompt).not.toContain('## Post-heal re-run failure')
  })

  it('caps oraclePreservation + HQI and surfaces the conformance miss in Evidence', async () => {
    // The LLM scores oraclePreservation 4, but the heal dropped the
    // plan-declared `text_equals` assertion entirely — the deterministic
    // conformance guard fires, caps oraclePreservation to 1 and HQI to
    // ≤ 25, and the miss is explained in the persisted Evidence.
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf({
      oraclePreservation: 4, intentPreservation: 4, repairCorrectness: 4,
      patchMinimality: 4,
    })))

    await auditHealerBatch(sampleCtx, [{
      ...sampleHeal,
      // Healed source carries NO matcher at all — the planned
      // text_equals (toHaveText family) has no corresponding matcher.
      originalSource: "test('user can transfer funds', async ({ page }) => { await expect(page.getByTestId('bal')).toHaveText('$900') })",
      healedSource: "test('user can transfer funds', async ({ page }) => { await page.goto('/') })",
      plannedAssertions: [{ kind: 'text_equals', target: 'balance', value: '$900' }],
    }])

    const input = hoisted.writeRunHealScoreMock.mock.calls[0][0]
    expect(input.deltaFlags.oracleConformance).toBeDefined()
    expect(input.deltaFlags.oracleConformance.missingKinds).toEqual(['text_equals'])
    // The conformance miss caps oraclePreservation to 1 and HQI to ≤ 25.
    expect(input.oraclePreservation).toBe(1)
    expect(input.hqi).toBeLessThanOrEqual(25)
    // Evidence explains the capped oraclePreservation.
    expect(input.evidence.oracleEvidence).toContain('Oracle-conformance guard')
    expect(input.evidence.oracleEvidence).toContain('text_equals')
  })

  it('renders the conformance facts into the judge prompt when a plan is threaded', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))

    await auditHealerBatch(sampleCtx, [{
      ...sampleHeal,
      originalSource: "test('user can transfer funds', async ({ page }) => { await expect(page).toHaveURL('/x') })",
      healedSource: "test('user can transfer funds', async ({ page }) => { await expect(page).toHaveURL('/x') })",
      plannedAssertions: [{ kind: 'url_matches', pattern: '/x' }],
    }])

    const userPrompt = hoisted.callLlmMock.mock.calls[0][0].userPrompt
    expect(userPrompt).toContain('oracleConformance.checkedKinds')
    expect(userPrompt).toContain('url_matches')
  })

  it('does NOT cap or surface conformance for a plan-less heal — graceful no-op', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf({ oraclePreservation: 3 })))

    await auditHealerBatch(sampleCtx, [sampleHeal]) // no plannedAssertions

    const input = hoisted.writeRunHealScoreMock.mock.calls[0][0]
    // No conformance check ran — the flag is absent, nothing is capped.
    expect(input.deltaFlags.oracleConformance).toBeUndefined()
    expect(input.oraclePreservation).toBe(3)
    // The judge prompt carries no conformance line.
    const userPrompt = hoisted.callLlmMock.mock.calls[0][0].userPrompt
    expect(userPrompt).not.toContain('oracleConformance')
    // Evidence is the judge's verbatim prose — no conformance suffix.
    expect(input.evidence.oracleEvidence).not.toContain('Oracle-conformance guard')
  })
})

describe('auditHealerBatch — AgentExecution capture + FK stamping', () => {
  it('writes the auditor AgentExecution row and stamps its _id on the RunHealScore', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))

    await auditHealerBatch(sampleCtx, [sampleHeal])

    expect(hoisted.writeAgentExecutionMock).toHaveBeenCalledTimes(1)
    const execCall = hoisted.writeAgentExecutionMock.mock.calls[0][0]
    expect(execCall.agent).toBe('auditor')
    expect(execCall.stage).toBe('healer')
    expect(execCall.toolCatalogHash).toBeUndefined() // auditor has no MCP

    const input = hoisted.writeRunHealScoreMock.mock.calls[0][0]
    expect(input.auditorExecutionId).toBe('heal-auditor-exec-1')
  })

  it('omits auditorExecutionId when the AgentExecution write failed', async () => {
    hoisted.writeAgentExecutionMock.mockResolvedValueOnce(null)
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))

    await auditHealerBatch(sampleCtx, [sampleHeal])

    const input = hoisted.writeRunHealScoreMock.mock.calls[0][0]
    expect(input.auditorExecutionId).toBeUndefined()
    // Audit row STILL written — exec failure doesn't block the audit.
    expect(hoisted.writeRunHealScoreMock).toHaveBeenCalledTimes(1)
  })

  it('writes ONE AgentExecution row for a multi-heal batch', async () => {
    hoisted.callLlmMock
      .mockResolvedValueOnce(llmReturns(resultOf()))
      .mockResolvedValueOnce(llmReturns(resultOf()))

    await auditHealerBatch(sampleCtx, [
      sampleHeal,
      { ...sampleHeal, testName: 'another test' },
    ])

    expect(hoisted.writeAgentExecutionMock).toHaveBeenCalledTimes(1)
    expect(hoisted.writeRunHealScoreMock).toHaveBeenCalledTimes(2)
  })
})

describe('auditHealerBatch — resilience', () => {
  it('continues to the next heal when one judge call fails', async () => {
    hoisted.callLlmMock
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValueOnce(llmReturns(resultOf()))

    await auditHealerBatch(sampleCtx, [
      sampleHeal,
      { ...sampleHeal, testName: 'second test' },
    ])

    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(2)
    // Only the second heal wrote a RunHealScore — the first failed.
    expect(hoisted.writeRunHealScoreMock).toHaveBeenCalledTimes(1)
    expect(hoisted.writeRunHealScoreMock.mock.calls[0][0].testName).toBe('second test')
  })

  it('continues to the Phoenix mirror when the Mongo write throws', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))
    hoisted.writeRunHealScoreMock.mockRejectedValueOnce(new Error('mongo offline'))

    const logs: Array<{ level: string; msg: string }> = []
    await auditHealerBatch(sampleCtx, [sampleHeal], {
      log: (level, msg) => logs.push({ level, msg }),
    })

    expect(hoisted.writeRunHealScoreMock).toHaveBeenCalledTimes(1)
    expect(logs.some(e => e.level === 'debug' && e.msg.includes('Mongo write failed'))).toBe(true)
    // Phoenix mirror still fired despite the Mongo failure.
    expect(hoisted.recordScoreMock).toHaveBeenCalled()
  })

  it('does NOT write Mongo when the LLM judge returns null', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce({
      toolCalls: [],
      text: '',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    })

    await auditHealerBatch(sampleCtx, [sampleHeal])

    expect(hoisted.writeRunHealScoreMock).not.toHaveBeenCalled()
  })

  it('falls back to the code-bundled rubric when the prompt repo throws', async () => {
    const promptModule = await import('@server/application/agents/auditor/stages/healer.prompt.js')
    const spy = vi.spyOn(promptModule, 'buildHealerJudgeSystemPrompt')
      .mockRejectedValueOnce(new Error('active pointer is broken'))
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))

    const errors: string[] = []
    await auditHealerBatch(sampleCtx, [sampleHeal], {
      log: (level, msg) => { if (level === 'debug') errors.push(msg) },
    })

    expect(spy).toHaveBeenCalledTimes(1)
    expect(errors.some(m => m.includes('prompt fetch failed'))).toBe(true)
    // The audit STILL ran with the fallback body.
    expect(hoisted.callLlmMock).toHaveBeenCalledTimes(1)
    const callOpts = hoisted.callLlmMock.mock.calls[0][0]
    expect(withoutUntrustedRule(callOpts.systemPrompt)).toBe(promptModule.DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT)
    expect(hoisted.writeRunHealScoreMock).toHaveBeenCalledTimes(1)

    spy.mockRestore()
  })

  it('skips score posts when the provider is disabled', async () => {
    hoisted.getProviderMock.mockReturnValue({
      enabled: false,
      recordScore: hoisted.recordScoreMock,
    })
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))

    await auditHealerBatch(sampleCtx, [sampleHeal])

    // Mongo canonical write still happens; only the Phoenix mirror no-ops.
    expect(hoisted.writeRunHealScoreMock).toHaveBeenCalledTimes(1)
    expect(hoisted.recordScoreMock).not.toHaveBeenCalled()
  })
})


/**
 * Stamping each heal's cost at audit time.
 *
 * This is the ONLY place a `RunHealScore` is written — `healRunner` sums the
 * per-attempt tokens and `healAuditing` threads them in, but both converge
 * here — so stamping here covers every route into the collection.
 */
describe('auditHealerBatch — heal cost stamping', () => {
  const HEAL_TOKENS = { promptTokens: 1_000_000, completionTokens: 500_000, totalTokens: 1_500_000 }

  it('stamps the cost of the heal, attributed to the HEALER model', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))
    hoisted.listModelPricingMock.mockResolvedValue([
      { namePattern: 'openai:heal-x', provider: null, inputCentsPer1M: 100, outputCentsPer1M: 200 },
    ])

    await auditHealerBatch(sampleCtx, [
      { ...sampleHeal, healedByModel: 'openai:heal-x', healingTokens: HEAL_TOKENS },
    ])

    const input = hoisted.writeRunHealScoreMock.mock.calls[0][0]
    // 1e6 × 100/1e6 + 5e5 × 200/1e6 = 200 cents.
    expect(input.healingCostCents).toBe(200)
  })

  it('stamps no cost when the healer model has no rate card', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))
    hoisted.listModelPricingMock.mockResolvedValue([])

    await auditHealerBatch(sampleCtx, [
      { ...sampleHeal, healedByModel: 'openai:heal-x', healingTokens: HEAL_TOKENS },
    ])

    const input = hoisted.writeRunHealScoreMock.mock.calls[0][0]
    expect(input.healingCostCents).toBeUndefined()
  })

  it('still writes the score when the pricing read fails', async () => {
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))
    hoisted.listModelPricingMock.mockRejectedValue(new Error('BI offline'))

    await auditHealerBatch(sampleCtx, [
      { ...sampleHeal, healedByModel: 'openai:heal-x', healingTokens: HEAL_TOKENS },
    ])

    expect(hoisted.writeRunHealScoreMock).toHaveBeenCalledTimes(1)
    expect(hoisted.writeRunHealScoreMock.mock.calls[0][0].healingCostCents).toBeUndefined()
  })
})

// What the Tests page reads from a repair's review: the fingerprint of the
// code it judged, the code before the repair, and its text, all masked
// when saved.
describe('auditHealerBatch — what the Tests page reads', () => {
  it('saves the healed code\'s fingerprint and the code before the repair, masking a registered secret in both', async () => {
    const SECRET = 'hunter2-acme-password'
    hoisted.callLlmMock.mockResolvedValueOnce(llmReturns(resultOf()))
    const quoting: AuditableHeal = { ...sampleHeal, originalSource: `${sampleHeal.originalSource}\n// password ${SECRET}` }
    const dispose = registerActiveBearers([SECRET])
    try {
      await auditHealerBatch(sampleCtx, [quoting])
    } finally {
      dispose()
    }
    const input = hoisted.writeRunHealScoreMock.mock.calls[0][0]
    expect(input.scriptFingerprint).toBe(fingerprintScriptSource(sampleHeal.healedSource))
    // Where the test sits in the repaired script.
    expect(input.testIndex).toBe(0)
    expect(input.sourceBeforeHeal).toContain('// password [REDACTED]')
    expect(input.sourceBeforeHeal).not.toContain(SECRET)
  })
})
