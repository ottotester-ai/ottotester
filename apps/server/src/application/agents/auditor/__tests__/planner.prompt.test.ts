/**
 * Locks the planner-stage judge prompt's load-bearing content + the
 * user-prompt template's structural contract. Same shape as
 * `generator.prompt.test.ts` — pin the prose the rubric depends on,
 * not the prose that's just framing.
 */
import { describe, it, expect } from 'vitest'
import {
  DEFAULT_AUDITOR_PLANNER_SYSTEM_PROMPT,
  buildPlannerJudgeUserPrompt,
  auditPlannerSchema,
} from '@server/application/agents/auditor/stages/planner.prompt.js'
import { scanPlannerPlan, type PlannerPreScanResult } from '@server/application/agents/auditor/stages/planner.preScan.js'
import { savedPrerequisiteLine } from '@server/application/agents/prompts/planner.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'

// ── System prompt content guards ──────────────────────────────────

describe('DEFAULT_AUDITOR_PLANNER_SYSTEM_PROMPT — load-bearing content', () => {
  const prompt = DEFAULT_AUDITOR_PLANNER_SYSTEM_PROMPT

  it('frames as V&V with one validation + two verification dimensions', () => {
    expect(prompt).toMatch(/V&V applied to each test in the plan/i)
    expect(prompt).toMatch(/one \*\*validation\*\* question/)
    expect(prompt).toMatch(/two \*\*verification\*\* questions/)
  })

  it('declares the three LLM-scored dimensions with weights', () => {
    expect(prompt).toMatch(/objectiveCompletion \(40%\)/)
    expect(prompt).toMatch(/oracleQuality \(35%\)/)
    expect(prompt).toMatch(/stepExecutability \(25%\)/)
  })

  it('no longer references the merged / removed dimensions', () => {
    expect(prompt).not.toMatch(/instructionAdherence/)
    expect(prompt).not.toMatch(/coverageContribution/)
    expect(prompt).not.toMatch(/coverageEvidence/)
  })

  it('frames objectiveCompletion as bounded grounded expert judgment', () => {
    expect(prompt).toMatch(/grounded judgment/i)
    expect(prompt).toMatch(/Fidelity is the floor/)
    expect(prompt).toMatch(/On-target/)
    expect(prompt).toMatch(/Off-target/)
  })

  it('scores "Covers test objective" for each test, never for the whole plan', () => {
    expect(prompt).toMatch(/objectiveCompletion \(40%\)\*\* — the validation question, scored once per test/)
    expect(prompt).toMatch(/Per-test validation: is this test aimed at what was asked\?/)
    expect(prompt).toMatch(/Score only the tests that are there/)
    expect(prompt).not.toMatch(/scored once for the whole plan/i)
    expect(prompt).not.toMatch(/whole-plan grain/i)
    expect(prompt).not.toMatch(/per-plan dimension score/i)
    expect(prompt).not.toMatch(/Score the plan as a whole/i)
    expect(prompt).not.toMatch(/under-reach/i)
  })

  it('keeps evidence-first instruction with per-test objectiveEvidence + per-test evidence shapes', () => {
    expect(prompt).toMatch(/writing structured evidence that grounds the scores/)
    expect(prompt).toMatch(/planEvidence\.requestSummary/)
    expect(prompt).not.toMatch(/planEvidence\.objectiveEvidence/)
    expect(prompt).toMatch(/tests\[\]\.evidence\.objectiveEvidence/)
    expect(prompt).toMatch(/tests\[\]\.evidence\.representativeStep/)
    expect(prompt).toMatch(/tests\[\]\.evidence\.strongestExpect/)
    expect(prompt).toMatch(/tests\[\]\.evidence\.faultCheck/)
  })

  it('sharpens oracleQuality to depth AND relevance (would fail if the behavior broke)', () => {
    expect(prompt).toMatch(/strong AND relevant/)
    expect(prompt).toMatch(/would fail if the targeted behavior broke/)
  })

  it('caps oracleQuality on a self-consuming precondition, with the empty-state carve-out', () => {
    expect(prompt).toContain('Self-consuming precondition')
    expect(prompt).toMatch(/score no higher than 1/i)
    // must judge by the step sequence (intent), not the assertion phrasing
    expect(prompt).toMatch(/step sequence/i)
    // carve-out preserved
    expect(prompt).toMatch(/search-returns-nothing/i)
  })

  it('caps oracleQuality when no check would fail under the fault the description names', () => {
    expect(prompt).toContain('Misses its own fault')
    expect(prompt).toMatch(/relevance half of this dimension/)
    expect(prompt).toMatch(/Picture that fault happening and ask whether any `expect` in the test would fail/)
    expect(prompt).toMatch(/score `oracleQuality` no higher than 1/)
    // the checks that hold whether or not the fault happened
    expect(prompt).toMatch(/"the list is visible" or "at least one result"/)
    // a baseline comparison is named as the check that does catch it
    expect(prompt).toMatch(/compares against a baseline recorded earlier in the same test/)
    expect(prompt).not.toMatch(/patent|USPTO|Boolean operator/i)
  })

  it('lists the pre-scan cap rules (duplicateTestNames is forensic-only now)', () => {
    expect(prompt).toMatch(/testWithNoExpects.*oracleQuality.*= 0/)
    expect(prompt).toMatch(/outcomeStepMissingExpect.*oracleQuality.*≤ 1/)
    expect(prompt).toMatch(/weakExpect.*oracleQuality.*≤ 1/)
    expect(prompt).toMatch(/missingFixtureForRole.*stepExecutability.*≤ 1/)
    expect(prompt).toMatch(/duplicateTestNames.*forensic/)
  })

  it('caps "Steps can run" for a Requires nothing provides, like a missing sign-in', () => {
    expect(prompt).toMatch(/requiresNothingProvides.*stepExecutability.*≤ 1/)
  })

  it('caps "Steps can run" for a test that relies on data it neither creates nor requires, and has the evidence name the data', () => {
    expect(prompt).toContain('**Relies on data it neither creates nor requires → score no higher than 1.**')
    expect(prompt).toContain('"Terminate an employee" searches for an employee named "AutoTestFirst"')
    expect(prompt).toContain('Name the data it relies on in `evidence.representativeStep`')
  })

  it('explains labels, saved prerequisite tests, and which tests count toward the limit', () => {
    expect(prompt).toContain("`testsCountedTowardMax` is how many of the plan's tests count toward `maxTestCases`")
    expect(prompt).toContain('the prerequisite tests that the counted tests need do not count')
    expect(prompt).toContain('A Requires that one of those provides is met.')
  })

  it('forces strict JSON output via submitAudit tool', () => {
    expect(prompt).toMatch(/Strict JSON via the `submitAudit` tool/)
    expect(prompt).toMatch(/no prose, no markdown code fences/)
  })

  it('does NOT instruct the model to emit PQI directly (composite is server-side)', () => {
    expect(prompt).toMatch(/computed downstream/)
    expect(prompt).toMatch(/Do NOT emit PQI/)
  })
})

// ── User prompt template ──────────────────────────────────────────

function emptyPreScan(): PlannerPreScanResult {
  return {
    testWithNoExpects: { matched: false, offenders: [] },
    outcomeStepMissingExpect: { matched: false, offenders: [] },
    weakExpect: { matched: false, locations: [] },
    signInPageCheck: { matched: false, locations: [] },
    duplicateTestNames: { matched: false, duplicates: [] },
    missingFixtureForRole: { matched: false, offenders: [] },
    splitIdentityFields: { matched: false, offenders: [] },
    requiresNothingProvides: { matched: false, offenders: [] },
  }
}

function smallPlan(): PlaywrightPlan {
  return {
    overview: 'Smoke',
    suites: [{
      name: 'Records',
      tests: [{
        name: 'Admin can create a record',
        file: 'tests/records/create.spec.ts',
        steps: [{ perform: 'Click save', expect: [{ kind: 'visible', target: 'the new record', value: true }] }],
      }],
    }],
  }
}

describe('buildPlannerJudgeUserPrompt — structural contract', () => {
  it('renders the four top-level sections in order', () => {
    const out = buildPlannerJudgeUserPrompt({
      plan: smallPlan(),
      request: { maxTestCases: 5 },
      preScan: emptyPreScan(),
    })
    // The rubric reads request context FIRST; pin the order so a
    // reshuffle here doesn't silently change what the model sees.
    const headerOrder = [
      out.indexOf('# Plan to audit'),
      out.indexOf('## Request context'),
      out.indexOf('## Plan'),
      out.indexOf('## System pre-scan'),
    ]
    expect(headerOrder.every(i => i >= 0)).toBe(true)
    for (let i = 1; i < headerOrder.length; i++) {
      expect(headerOrder[i]).toBeGreaterThan(headerOrder[i - 1])
    }
  })

  it('renders request context with every field even when empty', () => {
    const out = buildPlannerJudgeUserPrompt({
      plan: smallPlan(),
      request: {},
      preScan: emptyPreScan(),
    })
    // The `enabledCategories` line was dropped — categories
    // are no longer an input to the planner, so the auditor doesn't
    // surface them either.
    expect(out).toMatch(/maxTestCases: \(not set\)/)
    expect(out).toMatch(/aiInstructions: \(none\)/)
    expect(out).toMatch(/additionalInstructions: \(none\)/)
    expect(out).toMatch(/existingFixtureRoles: \(none\)/)
    expect(out).not.toMatch(/enabledCategories/)
  })

  it('renders supplied request fields verbatim', () => {
    const out = buildPlannerJudgeUserPrompt({
      plan: smallPlan(),
      request: {
        aiInstructions: 'Focus on admin flows',
        additionalInstructions: 'Use staging credentials',
        maxTestCases: 7,
      },
      existingFixtureRoles: ['admin', 'reviewer'],
      preScan: emptyPreScan(),
    })
    expect(out).toMatch(/maxTestCases: 7/)
    expect(out).toMatch(/aiInstructions: Focus on admin flows/)
    expect(out).toMatch(/additionalInstructions: Use staging credentials/)
    expect(out).toMatch(/existingFixtureRoles: admin, reviewer/)
  })

  it('renders user-selected candidates as directives when supplied', () => {
    const out = buildPlannerJudgeUserPrompt({
      plan: smallPlan(),
      request: {},
      pickedCandidates: [
        { name: 'Quick Lookup 11-digit', description: 'Search by application number', intent: 'happy-path' },
      ],
      preScan: emptyPreScan(),
    })
    expect(out).toMatch(/## User-selected candidate tests \(DIRECTIVES\)/)
    expect(out).toMatch(/treat them as directives the plan must honor/)
    // Graded per test: a test that realizes one is on target; a missing one isn't scored.
    expect(out).toMatch(/A test that realizes one of them is on target; grade its `objectiveCompletion`/)
    expect(out).toMatch(/Tests the plan should have had are not scored/)
    expect(out).not.toMatch(/a directive the plan does not cover is a gap/)
    expect(out).toMatch(/Quick Lookup 11-digit/)
    expect(out).toMatch(/Search by application number/)
  })

  it('omits the candidates section when the user picked none', () => {
    const out = buildPlannerJudgeUserPrompt({ plan: smallPlan(), request: {}, preScan: emptyPreScan() })
    expect(out).not.toMatch(/User-selected candidate tests/)
  })

  it('renders RAG-suggested candidates as ADVISORY (not directives) when supplied', () => {
    const out = buildPlannerJudgeUserPrompt({
      plan: smallPlan(),
      request: {},
      suggestedCandidates: [
        { name: 'Search rejects empty query', description: 'Submit with no terms', intent: 'negative' },
      ],
      preScan: emptyPreScan(),
    })
    expect(out).toMatch(/## Suggested test candidates \(ADVISORY/)
    expect(out).toMatch(/they are NOT directives/)
    // Advisory, so the plan must not be penalized merely for skipping one.
    expect(out).toMatch(/do not penalize a plan for not using one/)
    // Per test: no plan-wide "completeness gap" judgment.
    expect(out).not.toMatch(/completeness gap/)
    expect(out).toMatch(/Search rejects empty query/)
  })

  it('renders the reference-doc background context the planner saw', () => {
    const out = buildPlannerJudgeUserPrompt({
      plan: smallPlan(),
      request: {},
      backgroundContext: [
        { filename: 'glossary.md', text: 'A "mark" is a registered trademark.' },
      ],
      preScan: emptyPreScan(),
    })
    expect(out).toMatch(/## Background context \(reference material shown to the planner\)/)
    expect(out).toMatch(/Grade each test’s `objectiveCompletion` grounding against it/)
    expect(out).not.toMatch(/a plan that/i)
    expect(out).toMatch(/### glossary\.md/)
    expect(out).toMatch(/A "mark" is a registered trademark\./)
  })

  it('omits the parity sections when the run had no augmentation', () => {
    const out = buildPlannerJudgeUserPrompt({ plan: smallPlan(), request: {}, preScan: emptyPreScan() })
    expect(out).not.toMatch(/Suggested test candidates/)
    expect(out).not.toMatch(/Background context/)
  })

  it('omits the application context section when no fields are populated', () => {
    const out = buildPlannerJudgeUserPrompt({
      plan: smallPlan(),
      request: {},
      applicationContext: {},
      preScan: emptyPreScan(),
    })
    expect(out).not.toMatch(/# Application Context/)
  })

  it('includes the application context section when populated', () => {
    const out = buildPlannerJudgeUserPrompt({
      plan: smallPlan(),
      request: {},
      applicationContext: {
        applicationDomain: 'trademark clearance search',
        applicationUsageContext: 'Used by attorneys for prior-art lookups.',
      },
      preScan: emptyPreScan(),
    })
    expect(out).toMatch(/# Application Context/)
    expect(out).toMatch(/trademark clearance search/)
  })

  it('renders the plan as pretty-printed JSON in a fenced block', () => {
    const out = buildPlannerJudgeUserPrompt({
      plan: smallPlan(),
      request: {},
      preScan: emptyPreScan(),
    })
    expect(out).toMatch(/```json\n\{/)
    expect(out).toMatch(/"Admin can create a record"/)
  })

  it('emits every pre-scan flag line even when nothing matched', () => {
    const out = buildPlannerJudgeUserPrompt({
      plan: smallPlan(),
      request: {},
      preScan: emptyPreScan(),
    })
    expect(out).toMatch(/- testWithNoExpects: false/)
    expect(out).toMatch(/- outcomeStepMissingExpect: false/)
    expect(out).toMatch(/- weakExpect: false/)
    expect(out).toMatch(/- duplicateTestNames: false/)
    expect(out).toMatch(/- missingFixtureForRole: false/)
  })

  it('cites offender details when flags fire', () => {
    const out = buildPlannerJudgeUserPrompt({
      plan: smallPlan(),
      request: {},
      preScan: {
        testWithNoExpects: { matched: true, offenders: [{ testName: 'A', suite: 'S' }] },
        outcomeStepMissingExpect: { matched: false, offenders: [] },
        weakExpect: { matched: true, locations: [{ testName: 'B', suite: 'S', stepIndex: 1, expect: 'page is visible' }] },
        signInPageCheck: { matched: false, locations: [] },
        duplicateTestNames: { matched: true, duplicates: [{ name: 'Dup', suites: ['S', 'T'] }] },
        missingFixtureForRole: { matched: true, offenders: [{ testName: 'C', suite: 'S', role: 'admin' }] },
        splitIdentityFields: { matched: false, offenders: [] },
        requiresNothingProvides: { matched: false, offenders: [] },
      },
    })
    expect(out).toMatch(/testWithNoExpects: true \(1 offender\(s\): "A"\)/)
    expect(out).toMatch(/weakExpect: true \(1 location\(s\): "B" step 1: "page is visible"\)/)
    expect(out).toMatch(/duplicateTestNames: true \(1 group\(s\): "Dup" in S\+T\)/)
    expect(out).toMatch(/missingFixtureForRole: true \(1 offender\(s\): "C" role=admin\)/)
  })

  it('names a visible check on the page body as a weak check in the pre-scan section', () => {
    const plan: PlaywrightPlan = {
      suites: [{
        name: 'Checkout',
        tests: [{
          name: 'Checkout page opens',
          file: 'tests/checkout/opens.spec.ts',
          steps: [{ perform: 'Open checkout', expect: [{ kind: 'visible', target: 'the page body', value: true }] }],
        }],
      }],
    }
    const out = buildPlannerJudgeUserPrompt({ plan, request: {}, preScan: scanPlannerPlan({ plan }) })
    expect(out).toContain('- weakExpect: true (1 location(s): "Checkout page opens" step 0: "the page body is visible")')
  })
})

describe('buildPlannerJudgeUserPrompt — prerequisite tests (ADR 0041)', () => {
  /** A plan test with labels; the plan type has no fields for them. */
  const linked = (name: string, labels: { stateId?: string; stateRequires?: string[] } = {}) =>
    ({ name, file: `tests/${name}.spec.ts`, steps: [{ perform: 'Act', expect: [] }], ...labels }) as PlaywrightPlan['suites'][number]['tests'][number]

  it('tells the grader 2 tests count when 2 asked-for tests require 2 prerequisite tests', () => {
    const plan: PlaywrightPlan = { suites: [{ name: 'Employees', tests: [
      linked('Create an employee', { stateId: 'employee:exists' }),
      linked('Make the employee active', { stateId: 'employee:active', stateRequires: ['employee:exists'] }),
      linked('Terminate an employee', { stateRequires: ['employee:active'] }),
      linked('Rehire an employee', { stateRequires: ['employee:exists'] }),
    ] }] }
    const out = buildPlannerJudgeUserPrompt({ plan, request: { maxTestCases: 2 }, preScan: emptyPreScan() })
    expect(out).toContain(
      '- maxTestCases: 2\n- testsCountedTowardMax: 2 (normal tests that no other test in the plan requires; the prerequisite tests they need do not count)',
    )
  })

  it('lists the saved tests that provide a label and the saved tests the plan sends again', () => {
    const out = buildPlannerJudgeUserPrompt({
      plan: smallPlan(),
      request: {},
      preScan: emptyPreScan(),
      linkContext: {
        savedProviders: [
          { name: 'Create an employee', type: 'test', stateId: 'employee:exists', requires: [] },
          { name: 'Leave is pending', type: 'fixture', stateId: 'leave:pending', requires: ['employee:exists'] },
        ],
        keptSavedTests: [{ name: 'Make the employee active', stateId: 'employee:active', requires: ['employee:exists'] }],
      },
    })
    // The same line the planner's own "Existing Prerequisite Tests" list uses.
    expect(out).toContain([
      '- savedTestsThatProvideALabel:',
      '  ' + savedPrerequisiteLine({ stateId: 'employee:exists', name: 'Create an employee', requires: [] }),
      '  ' + savedPrerequisiteLine({ stateId: 'leave:pending', name: 'Leave is pending', requires: ['employee:exists'] }),
    ].join('\n'))
    expect(out).toContain('  - Provides `leave:pending` · "Leave is pending" · requires `employee:exists`')
    expect(out).toContain('- savedTestsThisPlanSendsAgain:\n  - "Make the employee active" · keeps Provides `employee:active` · keeps Requires `employee:exists`')
  })

  it('shows none when the variant has no saved prerequisite tests', () => {
    const out = buildPlannerJudgeUserPrompt({ plan: smallPlan(), request: {}, preScan: emptyPreScan() })
    expect(out).toContain('- prerequisiteTests: on')
    expect(out).toContain('- savedTestsThatProvideALabel: (none)')
    expect(out).toContain('- savedTestsThisPlanSendsAgain: (none)')
    expect(out).toContain('- testsCountedTowardMax: 1 ')
  })

  it('says prerequisite tests are off and the labels are ignored, instead of listing saved tests that meet a Requires', () => {
    const plan: PlaywrightPlan = { suites: [{ name: 'Employees', tests: [
      linked('Create an employee', { stateId: 'employee:exists' }),
      linked('Terminate an employee', { stateRequires: ['employee:exists'] }),
    ] }] }
    const out = buildPlannerJudgeUserPrompt({
      plan,
      request: { maxTestCases: 2 },
      preScan: emptyPreScan(),
      linkContext: {
        planPrerequisiteTests: false,
        savedProviders: [{ name: 'Old employee', type: 'test', stateId: 'employee:active', requires: [] }],
      },
    })
    expect(out).toContain('- prerequisiteTests: off (this run\'s template has "Automatically plan prerequisite tests" cleared, so the save took every Provides and Requires label off: ignore the labels in the plan; no test here is a prerequisite test, and no Requires is met)')
    expect(out).not.toContain('savedTestsThatProvideALabel')
    expect(out).not.toContain('Old employee')
    // With labels off, both tests count.
    expect(out).toContain('- testsCountedTowardMax: 2 ')
  })

  it('leaves a sign-in step the planner sent without its type out of the counted tests, as the save does', () => {
    const plan: PlaywrightPlan = { suites: [{ name: 'Employees', tests: [
      { ...linked('Sign in as admin'), role: 'admin' },
      { ...linked('Search employees'), role: 'admin' },
    ] }] }
    expect(buildPlannerJudgeUserPrompt({ plan, request: {}, preScan: emptyPreScan() })).toContain('- testsCountedTowardMax: 1 ')
  })

  it('names the test and the label when a Requires nothing provides is flagged', () => {
    const flagged = buildPlannerJudgeUserPrompt({
      plan: smallPlan(),
      request: {},
      preScan: { ...emptyPreScan(), requiresNothingProvides: { matched: true, offenders: [{ testName: 'Terminate an employee', suite: 'S', label: 'employee:active' }] } },
    })
    expect(flagged).toContain('- requiresNothingProvides: true (1 offender(s): "Terminate an employee" requires employee:active)')
    expect(buildPlannerJudgeUserPrompt({ plan: smallPlan(), request: {}, preScan: emptyPreScan() })).toContain('- requiresNothingProvides: false')
  })
})

// ── Zod schema validation ─────────────────────────────────────────

describe('auditPlannerSchema', () => {
  const validTest = {
    testName: 'T1',
    evidence: {
      objectiveEvidence: 'Targets the create flow the request names.',
      representativeStep: 'Click save',
      strongestExpect: 'record visible',
      faultCheck: 'Fault: save fails. "record visible" would fail.',
    },
    objectiveCompletion: 3,
    oracleQuality: 3,
    stepExecutability: 3,
  }
  const validResult = {
    planEvidence: { requestSummary: 'User requested CRUD coverage with no extra instructions.' },
    tests: [validTest],
  }
  const withTest = (overrides: Record<string, unknown>) => ({ ...validResult, tests: [{ ...validTest, ...overrides }] })

  it('accepts a valid 3-dimension result', () => {
    expect(auditPlannerSchema.safeParse(validResult).success).toBe(true)
  })

  it('has objectiveCompletion and its evidence inside each test, not on the plan', () => {
    expect(Object.keys(auditPlannerSchema.shape)).toEqual(['planEvidence', 'tests'])
    expect(Object.keys(auditPlannerSchema.shape.planEvidence.shape)).toEqual(['requestSummary'])
    const testShape = auditPlannerSchema.shape.tests.element.shape
    expect(Object.keys(testShape)).toContain('objectiveCompletion')
    expect(Object.keys(testShape.evidence.shape)).toContain('objectiveEvidence')
  })

  it('requires the per-test faultCheck the named-fault cap reads', () => {
    const { faultCheck: _omit, ...withoutFaultCheck } = validTest.evidence
    expect(auditPlannerSchema.safeParse(withTest({ evidence: withoutFaultCheck })).success).toBe(false)
  })

  it('accepts integer per-test objectiveCompletion values 0-4', () => {
    for (const v of [0, 1, 2, 3, 4]) {
      expect(auditPlannerSchema.safeParse(withTest({ objectiveCompletion: v })).success).toBe(true)
    }
  })

  it('rejects a per-test objectiveCompletion missing, out of range or non-integer', () => {
    const { objectiveCompletion: _omit, ...withoutObjective } = validTest
    expect(auditPlannerSchema.safeParse({ ...validResult, tests: [withoutObjective] }).success).toBe(false)
    expect(auditPlannerSchema.safeParse(withTest({ objectiveCompletion: 5 })).success).toBe(false)
    expect(auditPlannerSchema.safeParse(withTest({ objectiveCompletion: -1 })).success).toBe(false)
    expect(auditPlannerSchema.safeParse(withTest({ objectiveCompletion: 2.5 })).success).toBe(false)
  })

  it('rejects a per-test oracleQuality out of range', () => {
    expect(auditPlannerSchema.safeParse(withTest({ oracleQuality: 9 })).success).toBe(false)
  })

  it('requires objectiveEvidence in each test\'s evidence', () => {
    const { objectiveEvidence: _omit, ...withoutWords } = validTest.evidence
    expect(auditPlannerSchema.safeParse(withTest({ evidence: withoutWords })).success).toBe(false)
  })
})
