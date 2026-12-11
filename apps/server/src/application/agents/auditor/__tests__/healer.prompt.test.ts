/**
 * Healer-stage auditor prompt tests.
 *
 * Two layers, mirroring `generator.prompt.test.ts`:
 *   - System prompt: the locked HQI rubric — stable opening anchor,
 *     the four dimension headers in order, the cap rules, the
 *     closing output-format instruction, the build-function fallback path.
 *   - User prompt: golden assertions on the template — the four judge
 *     inputs (failure context, pre-heal source, healed source, the
 *     `## System pre-scan` delta-flag block).
 *
 * Plus a schema layer: the zod result schema accepts the evidence
 * block + four dimensions.
 */
import { describe, it, expect } from 'vitest'
import {
  DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT,
  buildHealerJudgeSystemPrompt,
  buildHealerJudgeUserPrompt,
  auditHealerSchema,
} from '@server/application/agents/auditor/stages/healer.prompt.js'
import type { RunHealScoreDeltaFlags } from '@server/db/biModels/RunHealScore.js'
import { withoutUntrustedRule } from '../../prompts/__tests__/_untrustedRule.js'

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

describe('DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT — HQI rubric', () => {
  it('starts with the stable opening sentence', () => {
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT.startsWith(
      'You are a strict reviewer of automated test heals.',
    )).toBe(true)
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain(
      'score four quality dimensions on a uniform 0–4 scale',
    )
  })

  it('declares the four dimension headers in order, V&V-tagged', () => {
    for (const header of [
      '## 1. intentPreservation — integer 0–4. *(Validation: still the right behavior?)*',
      '## 2. repairCorrectness — integer 0–4. *(Verification: does it fix the failure?)*',
      '## 3. oraclePreservation — integer 0–4. *(Verification: assertions kept as strong?)*',
      '## 4. patchMinimality — integer 0–4. *(Verification: surgical change?)*',
    ]) {
      expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain(header)
    }
    // The removed dimension leaves no trace in the rubric.
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).not.toContain('robustnessImprovement')
  })

  it('declares the six evidence-section fields (repairEvidence replaces robustnessEvidence)', () => {
    for (const field of [
      'failureContext',
      'repairEvidence',
      'intentEvidence',
      'oracleEvidence',
      'patchEvidence',
      'postHealFailureDiagnosis',
    ]) {
      expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain(field)
    }
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).not.toContain('robustnessEvidence')
  })

  it('instructs the model to diagnose the new failure on a failed re-run', () => {
    // The post-heal-failure input is declared as a possible input.
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('Post-heal re-run failure')
    // The model is told to diagnose the NEW failure, not restate the patch.
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain(
      'do NOT merely restate the patch',
    )
    // And to emit null when the re-run passed.
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain(
      'emit `postHealFailureDiagnosis` as **null**',
    )
  })

  it('explicitly instructs the model NOT to emit HQI (computed server-side)', () => {
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('you do NOT score HQI directly')
  })

  it('encodes the pre-scan caps for every delta flag', () => {
    // testRemovedOrSkipped / introducedEmptyAssertion → oraclePreservation = 0
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('`oraclePreservation` = 0')
    // introducedSilentSkipGuard → oraclePreservation ≤ 1
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('`oraclePreservation` cannot exceed 1')
    // introducedUrlRegexOr → intentPreservation ≤ 1
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('`intentPreservation` cannot exceed 1')
    // composite cap
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('HQI cannot exceed 25')
  })

  it('folds the masking signal into repairCorrectness (was robustnessImprovement)', () => {
    // The masking anti-pattern the removed dimension once owned now
    // lands in repairCorrectness anchor 2.
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('MASKING')
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('waitForTimeout')
  })

  it('grades a downstream-symptom-step fix as a repairCorrectness shortfall', () => {
    // repairCorrectness anchor 2 now names the "real, correct-looking
    // fix to the WRONG (downstream) step while the cause is upstream"
    // shape — the exact 34e443c3 miss — alongside the masking shape.
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('WRONG step')
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('upstream')
  })

  it('instructs the judge to score repairCorrectness against the trace neighborhood', () => {
    // The explicit tie so the model actually uses the new block rather
    // than treating it as background.
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain(
      'When scoring repairCorrectness, use the Trace neighborhood',
    )
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('EARLIEST plausible cause')
  })

  it('carves out the genuinely-wrong-failing-line case', () => {
    // Fixing the failing line IS correct when the failing line is the
    // cause — the target is downstream-fix-while-cause-upstream, not
    // editing-the-failing-line.
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('Carve-out:')
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain(
      'NOT *editing the failing line*',
    )
  })

  it('documents upstreamEdit as a heuristic that caps nothing', () => {
    // Unlike every other pre-scan fact, upstreamEdit must NOT be a cap —
    // ChatGPT's biggest point. The prompt says so explicitly.
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('`upstreamEdit`')
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('HEURISTIC, NOT a cap')
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('do NOT cap or hard-score on it')
  })

  it('lists the trace neighborhood as an input and notes it is not full ground truth', () => {
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('**Trace neighborhood**')
    // Necessary-but-not-sufficient framing (ChatGPT point 2).
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('not full ground truth')
  })

  it('includes the strict-scoring discipline section', () => {
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain('# Scoring discipline')
    expect(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT).toContain(
      'Anchor your scoring on the dimension anchors above, not on what feels like a reasonable average.',
    )
  })

  it('buildHealerJudgeSystemPrompt returns the rubric body unchanged (fallback path)', async () => {
    // With Mongo disconnected in unit tests, the repo serves the
    // registered code-bundled fallback — which must equal the constant.
    const out = await buildHealerJudgeSystemPrompt()
    expect(withoutUntrustedRule(out.body)).toBe(DEFAULT_AUDITOR_HEALER_SYSTEM_PROMPT)
    expect(out.name).toBe('auditor.healer.system')
    expect(out.version).toBe(0)
    expect(out.versionId).toBeNull()
  })
})

describe('buildHealerJudgeUserPrompt — template', () => {
  it('renders the failure context, both sources, and the pre-scan block', () => {
    const out = buildHealerJudgeUserPrompt({
      testName: 'user can transfer funds',
      originalSource: "test('user can transfer funds', async () => { /* old */ })",
      healedSource: "test('user can transfer funds', async () => { /* new */ })",
      failure: { error: 'locator resolved to 0 elements', failedLine: 7, failedSelector: '#submit' },
      preScan: cleanFlags,
    })
    expect(out.startsWith('# Heal to audit: user can transfer funds')).toBe(true)
    // Failure context
    expect(out).toContain('## Failure context')
    expect(out).toContain('locator resolved to 0 elements')
    expect(out).toContain('failingLine: 7')
    expect(out).toContain('failingSelector: #submit')
    // Both sources, each in its own fenced block
    expect(out).toContain('## Pre-heal test (the failing version)')
    expect(out).toContain('/* old */')
    expect(out).toContain("## Healed test (the healer's final output)")
    expect(out).toContain('/* new */')
    expect(out.match(/```typescript/g)?.length).toBe(2)
  })

  it('renders every delta flag in the System pre-scan block', () => {
    const out = buildHealerJudgeUserPrompt({
      testName: 't',
      originalSource: 'a',
      healedSource: 'b',
      failure: { error: 'boom' },
      preScan: {
        introducedEmptyAssertion: true,
        introducedUrlRegexOr: false,
        introducedSilentSkipGuard: true,
        introducedWholePageVisible: true,
        introducedCantFail: false,
        introducedCaughtCheck: false,
        introducedSignInPageCheck: false, introducedYesNoCheck: false,
        testRemovedOrSkipped: false,
        assertionCountDelta: -2,
        healedTestPassed: false,
      },
    })
    expect(out).toContain('## System pre-scan')
    expect(out).toContain('- introducedEmptyAssertion: true')
    expect(out).toContain('- introducedUrlRegexOr: false')
    expect(out).toContain('- introducedSilentSkipGuard: true')
    expect(out).toContain('- introducedWholePageVisible: true')
    expect(out).toContain('- testRemovedOrSkipped: false')
    expect(out).toContain('- assertionCountDelta: -2')
    expect(out).toContain('- healedTestPassed: false')
  })

  it('handles missing optional failure fields gracefully', () => {
    const out = buildHealerJudgeUserPrompt({
      testName: 't',
      originalSource: 'a',
      healedSource: 'b',
      failure: { error: 'boom' },
      preScan: cleanFlags,
    })
    expect(out).toContain('failingLine: (not reported)')
    expect(out).toContain('failingSelector: (not reported)')
  })

  it('OMITS the post-heal-failure section when the re-run passed', () => {
    const out = buildHealerJudgeUserPrompt({
      testName: 't',
      originalSource: 'a',
      healedSource: 'b',
      failure: { error: 'boom' },
      preScan: cleanFlags,
      // postHealFailure absent — the re-run passed.
    })
    expect(out).not.toContain('## Post-heal re-run failure')
  })

  it('renders the post-heal-failure section when the re-run failed', () => {
    const out = buildHealerJudgeUserPrompt({
      testName: 't',
      originalSource: 'a',
      healedSource: 'b',
      failure: { error: 'original boom', failedLine: 3 },
      preScan: { ...cleanFlags, healedTestPassed: false },
      postHealFailure: {
        error: 'TimeoutError: locator.click on #confirm',
        failedLine: 12,
        failedSelector: '#confirm',
        pageSnapshot: 'button "Cancel"',
        testSource: "test('t', async () => { await page.click('#confirm') })",
      },
    })
    expect(out).toContain('## Post-heal re-run failure')
    expect(out).toContain('The verification re-run FAILED')
    expect(out).toContain('TimeoutError: locator.click on #confirm')
    expect(out).toContain('failingLine: 12')
    expect(out).toContain('failingSelector: #confirm')
    // Grounding artifacts rendered when present.
    expect(out).toContain('### Healed test source at re-run time')
    expect(out).toContain("await page.click('#confirm')")
    expect(out).toContain('### Page snapshot at re-run-failure time')
    expect(out).toContain('button "Cancel"')
    // The original failure is still rendered too — both are in scope.
    expect(out).toContain('original boom')
  })

  it('renders the post-heal-failure section without grounding when none resolved', () => {
    const out = buildHealerJudgeUserPrompt({
      testName: 't',
      originalSource: 'a',
      healedSource: 'b',
      failure: { error: 'original boom' },
      preScan: { ...cleanFlags, healedTestPassed: false },
      postHealFailure: { error: 'new boom' },
    })
    expect(out).toContain('## Post-heal re-run failure')
    expect(out).toContain('new boom')
    // No grounding subsections when pageSnapshot / testSource are absent.
    expect(out).not.toContain('### Healed test source at re-run time')
    expect(out).not.toContain('### Page snapshot at re-run-failure time')
  })

  it('shows where a goto landed, through the shared renderer', () => {
    const out = buildHealerJudgeUserPrompt({
      testName: 't',
      originalSource: 'a',
      healedSource: 'b',
      failure: { error: 'boom', failedLine: 5 },
      preScan: cleanFlags,
      traceNeighborhood: [
        { timestampMs: -1200, action: 'Frame.goto', arg: '/', landedUrl: 'https://ppubs.uspto.gov/' },
      ],
    })
    expect(out).toContain("1. Frame.goto('/') → loaded https://ppubs.uspto.gov/")
  })

  it('renders the trace neighborhood block when provided', () => {
    const out = buildHealerJudgeUserPrompt({
      testName: 't',
      originalSource: 'a',
      healedSource: 'b',
      failure: { error: 'boom', failedLine: 5 },
      preScan: cleanFlags,
      traceNeighborhood: [
        { timestampMs: -1200, action: 'fill', selector: "getByLabel('Name')", arg: 'Peter' },
        { timestampMs: -300, action: 'click', selector: "getByRole('option')" },
      ],
    })
    expect(out).toContain('## Trace neighborhood (the 2 actions before the failure)')
    // The shared renderer's lines + failure anchor.
    expect(out).toContain('1. fill')
    expect(out).toContain('2. click')
    expect(out).toContain('failed immediately after the last action above')
    // Rendered BEFORE the pre-heal source so the judge reads the
    // sequence first.
    expect(out.indexOf('## Trace neighborhood')).toBeLessThan(
      out.indexOf('## Pre-heal test'),
    )
  })

  it('OMITS the trace neighborhood block when absent or empty', () => {
    const withoutNeighborhood = buildHealerJudgeUserPrompt({
      testName: 't',
      originalSource: 'a',
      healedSource: 'b',
      failure: { error: 'boom' },
      preScan: cleanFlags,
    })
    expect(withoutNeighborhood).not.toContain('## Trace neighborhood')

    const emptyNeighborhood = buildHealerJudgeUserPrompt({
      testName: 't',
      originalSource: 'a',
      healedSource: 'b',
      failure: { error: 'boom' },
      preScan: cleanFlags,
      traceNeighborhood: [],
    })
    expect(emptyNeighborhood).not.toContain('## Trace neighborhood')
  })

  it('renders the upstreamEdit heuristic in the pre-scan block, labeled as a heuristic', () => {
    const above = buildHealerJudgeUserPrompt({
      testName: 't',
      originalSource: 'a',
      healedSource: 'b',
      failure: { error: 'boom', failedLine: 5 },
      preScan: {
        ...cleanFlags,
        upstreamEdit: { failingLine: 5, firstEditedLine: 3, editedAboveFailingLine: true },
      },
    })
    expect(above).toContain('upstreamEdit (heuristic')
    expect(above).toContain('reached ABOVE the failing line')

    const atSymptom = buildHealerJudgeUserPrompt({
      testName: 't',
      originalSource: 'a',
      healedSource: 'b',
      failure: { error: 'boom', failedLine: 5 },
      preScan: {
        ...cleanFlags,
        upstreamEdit: { failingLine: 5, firstEditedLine: 5, editedAboveFailingLine: false },
      },
    })
    expect(atSymptom).toContain('stayed at/below the recorded symptom')
  })

  it('OMITS the upstreamEdit line when the fact is absent', () => {
    const out = buildHealerJudgeUserPrompt({
      testName: 't',
      originalSource: 'a',
      healedSource: 'b',
      failure: { error: 'boom' },
      preScan: cleanFlags,
    })
    expect(out).not.toContain('upstreamEdit')
  })
})

describe('auditHealerSchema — structured-output contract', () => {
  const evidence = {
    failureContext: 'fc',
    repairEvidence: 're',
    intentEvidence: 'ie',
    oracleEvidence: 'oe',
    patchEvidence: 'pe',
    postHealFailureDiagnosis: null,
  }

  it('accepts a complete result with the four dimensions', () => {
    const parsed = auditHealerSchema.safeParse({
      evidence,
      intentPreservation: 3,
      repairCorrectness: 4,
      oraclePreservation: 3,
      patchMinimality: 3,
    })
    expect(parsed.success).toBe(true)
  })

  it('rejects an out-of-range dimension score', () => {
    const parsed = auditHealerSchema.safeParse({
      evidence,
      intentPreservation: 5,
      repairCorrectness: 4,
      oraclePreservation: 3,
      patchMinimality: 3,
    })
    expect(parsed.success).toBe(false)
  })

  it('rejects a non-integer dimension score', () => {
    const parsed = auditHealerSchema.safeParse({
      evidence,
      intentPreservation: 2.5,
      repairCorrectness: 4,
      oraclePreservation: 3,
      patchMinimality: 3,
    })
    expect(parsed.success).toBe(false)
  })

  it('rejects a result missing the new repairEvidence field', () => {
    const { repairEvidence: _drop, ...withoutRepair } = evidence
    const parsed = auditHealerSchema.safeParse({
      evidence: withoutRepair,
      intentPreservation: 3,
      repairCorrectness: 4,
      oraclePreservation: 3,
      patchMinimality: 3,
    })
    expect(parsed.success).toBe(false)
  })

  it('accepts a string postHealFailureDiagnosis (failed re-run)', () => {
    const parsed = auditHealerSchema.safeParse({
      evidence: { ...evidence, postHealFailureDiagnosis: 'Heal masked a deeper selector issue.' },
      intentPreservation: 3,
      repairCorrectness: 0,
      oraclePreservation: 3,
      patchMinimality: 3,
    })
    expect(parsed.success).toBe(true)
  })

  it('rejects a result missing postHealFailureDiagnosis entirely', () => {
    // The field is required-but-nullable: omitting it (vs passing null)
    // is a contract violation.
    const { postHealFailureDiagnosis: _omit, ...withoutDiagnosis } = evidence
    const parsed = auditHealerSchema.safeParse({
      evidence: withoutDiagnosis,
      intentPreservation: 3,
      repairCorrectness: 4,
      oraclePreservation: 3,
      patchMinimality: 3,
    })
    expect(parsed.success).toBe(false)
  })
})
