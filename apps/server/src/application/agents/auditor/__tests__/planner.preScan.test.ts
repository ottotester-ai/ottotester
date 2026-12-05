/**
 * Pins the deterministic pre-scan contract for the planner-stage auditor.
 *
 * Each describe block locks one flag. Pattern matches the generator-
 * stage anti-pattern test layout: positive cases first (the flag fires
 * as expected), then negative / boundary cases (the flag stays quiet).
 *
 * Future flag additions (e.g. `tagSpam` and `unknownCategory` once the
 * planner output schema carries categories) land as new describe blocks
 * here with no churn to the existing five.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, it, expect } from 'vitest'
import {
  scanPlannerPlan,
  countTestsTowardMax,
  isWholePageTarget,
  WEAK_EXPECT_PATTERNS,
  WHOLE_PAGE_SELECTORS,
  WHOLE_PAGE_TARGETS,
} from '@server/application/agents/auditor/stages/planner.preScan.js'
import type { KeptSavedTest, SavedProvider } from '@server/domain/testPlans/checks/linkChecks.js'
import { shredPlan } from '@server/domain/testCases/index.js'
import type { PlaywrightPlan, PlaywrightPlanTest } from '@server/domain/testPlans/types.js'
import type { TypedAssertion } from '@server/db/models/TestPlan.js'

// ── Test fixtures ──────────────────────────────────────────────────

/** Loose step shape the fixtures below pass — `expect` may be plain
 * strings (sugar) which `makeTest` normalizes to `freeform` typed
 * assertions. The weak-check pattern scan runs against the rendered
 * prose, so a freeform clause carrying weak-check text fires exactly as a
 * plain string did before typed assertions. */
type LooseStep = { perform?: string; expect: Array<string | TypedAssertion> }

function normalizeExpect(expect: Array<string | TypedAssertion>): TypedAssertion[] {
  return expect.map(e => (typeof e === 'string' ? { kind: 'freeform', text: e } : e))
}

function makeTest(
  overrides: Omit<Partial<PlaywrightPlanTest>, 'steps'> & { name: string; steps?: LooseStep[] },
): PlaywrightPlanTest {
  const { steps, ...rest } = overrides
  return {
    file: `tests/${overrides.name.toLowerCase().replace(/\s+/g, '-')}.spec.ts`,
    steps: (steps ?? []).map(s => ({ perform: s.perform, expect: normalizeExpect(s.expect) })),
    ...rest,
  }
}

function planOf(...tests: PlaywrightPlanTest[]): PlaywrightPlan {
  return { suites: [{ name: 'Suite A', tests }] }
}

// ── testWithNoExpects ──────────────────────────────────────────────

describe('scanPlannerPlan — testWithNoExpects', () => {
  it('fires on a test whose every step has empty expect', () => {
    const plan = planOf(makeTest({
      name: 'Smoke',
      steps: [
        { perform: 'Navigate', expect: [] },
        { perform: 'Click around', expect: [] },
      ],
    }))
    const r = scanPlannerPlan({ plan })
    expect(r.testWithNoExpects.matched).toBe(true)
    expect(r.testWithNoExpects.offenders).toEqual([{ testName: 'Smoke', suite: 'Suite A' }])
  })

  it('stays quiet when at least one step has a non-empty expect', () => {
    const plan = planOf(makeTest({
      name: 'Real',
      steps: [
        { perform: 'Navigate', expect: [] },
        { perform: 'Submit', expect: ['success message visible'] },
      ],
    }))
    expect(scanPlannerPlan({ plan }).testWithNoExpects.matched).toBe(false)
  })

  it('flags a zero-step test (degenerate case)', () => {
    const plan = planOf(makeTest({ name: 'Empty', steps: [] }))
    const r = scanPlannerPlan({ plan })
    expect(r.testWithNoExpects.matched).toBe(true)
    expect(r.testWithNoExpects.offenders[0].testName).toBe('Empty')
  })

  it('skips fixture-type tests (canonical login fixture has all-empty expects)', () => {
    // Fixtures are setup; the success signal is the storage-state
    // write, not a final expect. A login fixture with empty expects
    // throughout is the normal pattern, not a smell. Mirrors the same
    // fixture-skip behavior in outcomeStepMissingExpect.
    const plan = planOf(makeTest({
      name: 'Login as Admin',
      type: 'fixture',
      role: 'admin',
      steps: [
        { perform: 'Fill email', expect: [] },
        { perform: 'Fill password', expect: [] },
        { perform: 'Click submit', expect: [] },
      ],
    }))
    expect(scanPlannerPlan({ plan }).testWithNoExpects.matched).toBe(false)
  })
})

// ── outcomeStepMissingExpect ───────────────────────────────────────

describe('scanPlannerPlan — outcomeStepMissingExpect', () => {
  it('fires when the LAST step has empty expect even if interim steps do', () => {
    const plan = planOf(makeTest({
      name: 'Walked away',
      steps: [
        { perform: 'Navigate', expect: ['URL is /records'] },
        { perform: 'Click new', expect: ['form is visible'] },
        { perform: 'Submit', expect: [] }, // outcome missing
      ],
    }))
    const r = scanPlannerPlan({ plan })
    expect(r.outcomeStepMissingExpect.matched).toBe(true)
    expect(r.outcomeStepMissingExpect.offenders).toEqual([{ testName: 'Walked away', suite: 'Suite A' }])
  })

  it('stays quiet when interim steps are empty but the last step has an expect', () => {
    // This is the canonical planner pattern — nav/fill steps empty,
    // outcome step asserts the result. Should NOT fire.
    const plan = planOf(makeTest({
      name: 'Canonical',
      steps: [
        { perform: 'Navigate to /records/new', expect: [] },
        { perform: 'Fill the title field', expect: [] },
        { perform: 'Click Save', expect: ['Record appears in the list'] },
      ],
    }))
    expect(scanPlannerPlan({ plan }).outcomeStepMissingExpect.matched).toBe(false)
  })

  it('skips fixture-type tests (their final step is setup, not assertion)', () => {
    const plan = planOf(makeTest({
      name: 'Login as Admin',
      type: 'fixture',
      role: 'admin',
      steps: [
        { perform: 'Fill email', expect: [] },
        { perform: 'Click submit', expect: [] }, // empty on a fixture — OK
      ],
    }))
    expect(scanPlannerPlan({ plan }).outcomeStepMissingExpect.matched).toBe(false)
  })
})

// ── weakExpect ──────────────────────────────────────────────────

describe('scanPlannerPlan — weakExpect', () => {
  it('fires on the patterns the planner system prompt calls out', () => {
    const plan = planOf(
      makeTest({ name: 'A', steps: [{ perform: 'Open', expect: ['page is visible'] }] }),
      makeTest({ name: 'B', steps: [{ perform: 'Open', expect: ['the page loads'] }] }),
      makeTest({ name: 'C', steps: [{ perform: 'Open', expect: ['list is populated'] }] }),
      makeTest({ name: 'D', steps: [{ perform: 'Open', expect: ['should work'] }] }),
      makeTest({ name: 'E', steps: [{ perform: 'Open', expect: ['no errors'] }] }),
    )
    const r = scanPlannerPlan({ plan })
    expect(r.weakExpect.matched).toBe(true)
    // Each test contributed one location.
    expect(r.weakExpect.locations).toHaveLength(5)
    expect(r.weakExpect.locations.map(l => l.testName).sort()).toEqual(['A', 'B', 'C', 'D', 'E'])
  })

  it('stays quiet on substantive expects even when they mention a "page"', () => {
    const plan = planOf(makeTest({
      name: 'Strong',
      steps: [
        { perform: 'Submit', expect: [
          'the success page heading reads "Order received"',
          'the order summary shows the items just added',
        ] },
      ],
    }))
    expect(scanPlannerPlan({ plan }).weakExpect.matched).toBe(false)
  })

  it('cites the exact (test, step, expect) location for each match', () => {
    const plan = planOf(makeTest({
      name: 'Mixed',
      steps: [
        { perform: 'Navigate', expect: [] },
        { perform: 'Submit', expect: ['the new record appears', 'page is visible'] }, // second is a weak check
      ],
    }))
    const r = scanPlannerPlan({ plan })
    expect(r.weakExpect.locations).toEqual([
      { testName: 'Mixed', suite: 'Suite A', stepIndex: 1, expect: 'page is visible' },
    ])
  })

  it('keeps catching every phrase the list caught before whole-page targets', () => {
    const before = [
      'page is visible', 'The page is visible.', 'the page loads', 'page loaded correctly',
      'the page is loaded', 'the page renders properly', 'page displays as expected',
      'list is populated', 'the list is populated', 'should work', 'it should work',
      'works correctly', 'everything works as expected', 'no errors', 'no errors shown',
    ]
    const plan = planOf(...before.map((text, i) => makeTest({ name: `T${i}`, steps: [{ expect: [text] }] })))
    expect(scanPlannerPlan({ plan }).weakExpect.locations.map(l => l.expect)).toEqual(before)
  })

  it('exports the pattern list for transparency / inspection', () => {
    expect(Array.isArray(WEAK_EXPECT_PATTERNS)).toBe(true)
    expect(WEAK_EXPECT_PATTERNS.length).toBeGreaterThan(0)
    expect(WEAK_EXPECT_PATTERNS.every(p => p instanceof RegExp)).toBe(true)
  })
})

describe('scanPlannerPlan — weakExpect on the whole page', () => {
  const visible = (target: string, value = true): TypedAssertion => ({ kind: 'visible', target, value })
  const listed = (...expects: Array<string | TypedAssertion>) => {
    const plan = planOf(...expects.map((e, i) => makeTest({ name: `T${i}`, steps: [{ expect: [e] }] })))
    return scanPlannerPlan({ plan }).weakExpect.locations
  }

  it('lists a typed visible check on "the page body"', () => {
    const plan = planOf(makeTest({ name: 'Body', steps: [{ perform: 'Open', expect: [visible('the page body')] }] }))
    expect(scanPlannerPlan({ plan }).weakExpect).toEqual({
      matched: true,
      locations: [{ testName: 'Body', suite: 'Suite A', stepIndex: 0, expect: 'the page body is visible' }],
    })
  })

  it('lists a typed visible check on every other whole-page word or selector', () => {
    const targets = ['page', 'body', 'the whole page', 'the entire screen', 'html', ':root']
    expect(listed(...targets.map(t => visible(t))).map(l => l.testName)).toEqual(['T0', 'T1', 'T2', 'T3', 'T4', 'T5'])
  })

  it('lists free-text checks that the whole page shows up', () => {
    const texts = ['the page body renders', 'the whole screen loads', 'the body is visible']
    expect(listed(...texts).map(l => l.expect)).toEqual(texts)
  })

  it('leaves visible checks on real targets alone, "document" and "window" included', () => {
    const targets = [
      'the checkout button', 'the page title', 'the order summary on the page',
      'the document', 'the uploaded document', 'the modal window',
    ]
    expect(listed(...targets.map(t => visible(t)))).toEqual([])
  })

  it('leaves a text check on the page body alone', () => {
    expect(listed({ kind: 'text_contains', target: 'the page body', value: 'Order placed' })).toEqual([])
  })

  it('leaves a "not visible" check on the page body alone', () => {
    expect(listed(visible('the page body', false))).toEqual([])
  })

  it('reads words and selectors by separate rules', () => {
    // A selector is exact: no leading "the", no case folding, no spaces.
    expect(isWholePageTarget('the :root')).toBe(false)
    expect(isWholePageTarget('HTML')).toBe(false)
    expect(isWholePageTarget(' html ')).toBe(false)
    expect(isWholePageTarget(' :root ')).toBe(false)
    expect(isWholePageTarget('html')).toBe(true)
    expect(isWholePageTarget(':root')).toBe(true)
    // Words ignore case and extra spaces.
    expect(isWholePageTarget('  The   Page  Body ')).toBe(true)
    expect(WHOLE_PAGE_SELECTORS).toEqual(['body', 'html', ':root', '#root', '#app', '#__next', 'main'])
    expect(WHOLE_PAGE_TARGETS).not.toContain('document')
    expect(WHOLE_PAGE_TARGETS).not.toContain('window')
  })

  it('still skips a malformed clause before matching', () => {
    const plan = planOf(makeTest({ name: 'Bad', steps: [{ expect: [] }] }))
    plan.suites[0].tests[0].steps[0].expect = [{ kind: 'visible', target: 'the page body' } as unknown as TypedAssertion]
    expect(scanPlannerPlan({ plan }).weakExpect.matched).toBe(false)
  })

  it('makes no network or AI call: the pre-scan imports only the shared plan checks and the models', () => {
    const source = readFileSync(fileURLToPath(new URL('../stages/planner.preScan.ts', import.meta.url)), 'utf8')
    const imports = [...source.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1]).sort()
    // The checks moved to the plans module; the pre-scan no longer reads
    // anything of the planner's `done` tool.
    // The opposite-outcome check is the planner's own, from the shared
    // checks, and a pick is matched by the planner's name rule.
    expect(imports).toEqual([
      '@server/application/candidateTests/inferCandidateId.js',
      '@server/application/scriptProcessing/outputChecks.js',
      '@server/db/models/plannedDataField.js',
      '@server/domain/testCases/index.js',
      '@server/domain/testPlans/checks/linkChecks.js',
      '@server/domain/testPlans/checks/stepChecks.js',
      '@server/domain/testPlans/types.js',
    ])
  })
})

// ── duplicateTestNames ─────────────────────────────────────────────

describe('scanPlannerPlan — duplicateTestNames', () => {
  it('fires on two tests with identical name across the plan', () => {
    const plan: PlaywrightPlan = {
      suites: [
        { name: 'Search', tests: [makeTest({ name: 'User can search', steps: [{ perform: 'x', expect: ['y'] }] })] },
        { name: 'Records', tests: [makeTest({ name: 'User can search', steps: [{ perform: 'x', expect: ['y'] }] })] },
      ],
    }
    const r = scanPlannerPlan({ plan })
    expect(r.duplicateTestNames.matched).toBe(true)
    expect(r.duplicateTestNames.duplicates).toEqual([
      { name: 'User can search', suites: ['Search', 'Records'] },
    ])
  })

  it('stays quiet when names differ even by one character', () => {
    const plan: PlaywrightPlan = {
      suites: [
        { name: 'S', tests: [
          makeTest({ name: 'User can search', steps: [{ perform: 'x', expect: ['y'] }] }),
          makeTest({ name: 'User can search ', steps: [{ perform: 'x', expect: ['y'] }] }), // trailing space
        ] },
      ],
    }
    // Verbatim dedup — trailing whitespace makes the names distinct.
    // Matches dispatcher's exact-name dedup key.
    expect(scanPlannerPlan({ plan }).duplicateTestNames.matched).toBe(false)
  })

  it('groups all suites a duplicate appears in (3+ copies)', () => {
    const plan: PlaywrightPlan = {
      suites: [
        { name: 'A', tests: [makeTest({ name: 'Same', steps: [{ perform: 'x', expect: ['y'] }] })] },
        { name: 'B', tests: [makeTest({ name: 'Same', steps: [{ perform: 'x', expect: ['y'] }] })] },
        { name: 'C', tests: [makeTest({ name: 'Same', steps: [{ perform: 'x', expect: ['y'] }] })] },
      ],
    }
    const r = scanPlannerPlan({ plan })
    expect(r.duplicateTestNames.duplicates[0]).toEqual({ name: 'Same', suites: ['A', 'B', 'C'] })
  })
})

// ── missingFixtureForRole ──────────────────────────────────────────

describe('scanPlannerPlan — missingFixtureForRole', () => {
  it('fires on a test with role but no in-plan fixture covering it AND no existing fixture', () => {
    const plan = planOf(makeTest({
      name: 'Admin lists records',
      role: 'admin',
      steps: [{ perform: 'Navigate', expect: ['rows visible'] }],
    }))
    const r = scanPlannerPlan({ plan, context: { existingFixtureRoles: [] } })
    expect(r.missingFixtureForRole.matched).toBe(true)
    expect(r.missingFixtureForRole.offenders).toEqual([
      { testName: 'Admin lists records', suite: 'Suite A', role: 'admin' },
    ])
  })

  it('stays quiet when a fixture in the same plan covers the role', () => {
    const plan = planOf(
      makeTest({
        name: 'Login as Admin',
        type: 'fixture',
        role: 'admin',
        steps: [{ perform: 'Fill', expect: [] }],
      }),
      makeTest({
        name: 'Admin lists records',
        role: 'admin',
        steps: [{ perform: 'Navigate', expect: ['rows visible'] }],
      }),
    )
    expect(scanPlannerPlan({ plan }).missingFixtureForRole.matched).toBe(false)
  })

  it('stays quiet when an existing variant fixture covers the role', () => {
    // No fixture in plan; existing fixture context says admin is covered.
    const plan = planOf(makeTest({
      name: 'Admin lists records',
      role: 'admin',
      steps: [{ perform: 'Navigate', expect: ['rows visible'] }],
    }))
    const r = scanPlannerPlan({ plan, context: { existingFixtureRoles: ['admin'] } })
    expect(r.missingFixtureForRole.matched).toBe(false)
  })

  it('skips fixture-type tests (they ARE the fixture, not a consumer)', () => {
    const plan = planOf(makeTest({
      name: 'Login as Reviewer',
      type: 'fixture',
      role: 'reviewer',
      steps: [{ perform: 'Fill', expect: [] }],
    }))
    expect(scanPlannerPlan({ plan }).missingFixtureForRole.matched).toBe(false)
  })

  it('skips tests with no role (unauthenticated tests need no fixture)', () => {
    const plan = planOf(makeTest({
      name: 'Public landing page renders',
      steps: [{ perform: 'Navigate', expect: ['heading visible'] }],
    }))
    expect(scanPlannerPlan({ plan }).missingFixtureForRole.matched).toBe(false)
  })
})

// ── Aggregate ──────────────────────────────────────────────────────

describe('scanPlannerPlan — aggregate', () => {
  it('returns a complete result object even on a perfect plan', () => {
    const plan = planOf(
      makeTest({
        name: 'Login as Admin',
        type: 'fixture',
        role: 'admin',
        steps: [{ perform: 'Fill', expect: [] }],
      }),
      makeTest({
        name: 'Admin can create a record',
        role: 'admin',
        steps: [
          { perform: 'Navigate to /records/new', expect: [] },
          { perform: 'Click Save', expect: ['Record appears in the list'] },
        ],
      }),
    )
    const r = scanPlannerPlan({ plan })
    expect(r.testWithNoExpects).toEqual({ matched: false, offenders: [] })
    expect(r.outcomeStepMissingExpect).toEqual({ matched: false, offenders: [] })
    expect(r.weakExpect).toEqual({ matched: false, locations: [] })
    expect(r.duplicateTestNames).toEqual({ matched: false, duplicates: [] })
    expect(r.missingFixtureForRole).toEqual({ matched: false, offenders: [] })
  })

  it('handles an empty plan without throwing', () => {
    expect(() => scanPlannerPlan({ plan: { suites: [] } })).not.toThrow()
  })
})

// ── splitIdentityFields ────────────────────────────────────────────

describe('scanPlannerPlan — splitIdentityFields', () => {
  it('flags a test that split one identity across a fill + assertion of equal value', () => {
    const plan = planOf(makeTest({
      name: 'Search then create user',
      steps: [{ perform: 'search', expect: ['found'] }],
      plannedDataFields: [
        { key: 'searchUsername', value: 'testuser123', source: 'fill' },
        { key: 'createdUsername', value: 'testuser123', source: 'assertion' },
      ],
    }))
    const r = scanPlannerPlan({ plan })
    expect(r.splitIdentityFields.matched).toBe(true)
    expect(r.splitIdentityFields.offenders).toEqual([
      { testName: 'Search then create user', suite: 'Suite A', pairs: [{ fillKey: 'searchUsername', assertionKey: 'createdUsername', value: 'testuser123' }] },
    ])
  })

  it('does not flag a clean plan (one field per identity) or distinct same-value fields', () => {
    const oneField = planOf(makeTest({
      name: 'Clean',
      steps: [{ perform: 'x', expect: ['y'] }],
      plannedDataFields: [{ key: 'username', value: 'testuser123', source: 'fill' }],
    }))
    expect(scanPlannerPlan({ plan: oneField }).splitIdentityFields.matched).toBe(false)

    const distinct = planOf(makeTest({
      name: 'Distinct',
      steps: [{ perform: 'x', expect: ['y'] }],
      plannedDataFields: [
        { key: 'firstName', value: 'Test', source: 'fill' },
        { key: 'lastName', value: 'Test', source: 'assertion' },
      ],
    }))
    expect(scanPlannerPlan({ plan: distinct }).splitIdentityFields.matched).toBe(false)
  })
})

// ── Prerequisite tests (ADR 0041) ──────────────────────────────────

/** A plan test with Provides and Requires labels. The plan type has no
 * fields for them: the planner sends them, and the save reads them. */
function linked(name: string, links: { stateId?: string; stateRequires?: string[]; type?: 'test' | 'fixture' } = {}): PlaywrightPlanTest {
  const { type, ...labels } = links
  return { ...makeTest({ name, ...(type ? { type } : {}), steps: [{ perform: 'Act', expect: ['The result shows'] }] }), ...labels } as PlaywrightPlanTest
}

const createEmployee: SavedProvider = { name: 'Create an employee', type: 'test', stateId: 'employee:exists', requires: [] }

describe('scanPlannerPlan — requiresNothingProvides', () => {
  it('flags a test that requires a label neither the plan nor the saved tests provide, naming the test and the label', () => {
    const plan = planOf(linked('Terminate an employee', { stateRequires: ['employee:active'] }))
    const r = scanPlannerPlan({ plan, context: { savedProviders: [createEmployee] } })
    expect(r.requiresNothingProvides).toEqual({
      matched: true,
      offenders: [{ testName: 'Terminate an employee', suite: 'Suite A', label: 'employee:active' }],
    })
  })

  it('is false when every Requires is met, by a test in the plan or a saved test', () => {
    const plan = planOf(
      linked('Make the employee active', { stateId: 'employee:active', stateRequires: ['employee:exists'] }),
      linked('Terminate an employee', { stateRequires: ['employee:active'] }),
    )
    expect(scanPlannerPlan({ plan, context: { savedProviders: [createEmployee] } }).requiresNothingProvides)
      .toEqual({ matched: false, offenders: [] })
  })

  it('counts a re-sent saved test by the Requires it keeps', () => {
    // Sent with no Requires, but the saved test keeps `leave:pending`,
    // which nothing provides.
    const plan = planOf(linked('Approve leave'))
    const kept: KeptSavedTest = { name: 'Approve leave', requires: ['leave:pending'] }
    expect(scanPlannerPlan({ plan, context: { keptSavedTests: [kept] } }).requiresNothingProvides.offenders)
      .toEqual([{ testName: 'Approve leave', suite: 'Suite A', label: 'leave:pending' }])
  })

  it('flags nothing when prerequisite tests are turned off, since the save takes the labels off', () => {
    const plan = planOf(linked('Terminate an employee', { stateRequires: ['employee:active'] }))
    expect(scanPlannerPlan({ plan, context: { planPrerequisiteTests: false } }).requiresNothingProvides.matched).toBe(false)
  })
})

describe('countTestsTowardMax', () => {
  it('counts the tests asked for, not the prerequisite tests they require', () => {
    const plan = planOf(
      linked('Create an employee', { stateId: 'employee:exists' }),
      linked('Make the employee active', { stateId: 'employee:active', stateRequires: ['employee:exists'] }),
      linked('Terminate an employee', { stateRequires: ['employee:active'] }),
      linked('Rehire an employee', { stateRequires: ['employee:active'] }),
    )
    expect(countTestsTowardMax(plan)).toBe(2)
  })

  it('counts a test with a label that nothing requires', () => {
    const plan = planOf(
      linked('Create an employee', { stateId: 'employee:exists' }),
      linked('Search employees'),
    )
    expect(countTestsTowardMax(plan)).toBe(2)
  })

  it('leaves out setup steps', () => {
    const plan = planOf(linked('Sign in as admin', { type: 'fixture' }), linked('Search employees'))
    expect(countTestsTowardMax(plan)).toBe(1)
  })

  it('follows a chain through a saved prerequisite test, the way pickTestsWithChains does', () => {
    // The plan's "Create an employee" is needed by the saved "Make the
    // employee active", which the plan's "Terminate an employee" requires.
    const savedActive: SavedProvider = { name: 'Make the employee active', type: 'test', stateId: 'employee:active', requires: ['employee:exists'] }
    const plan = planOf(
      linked('Create an employee', { stateId: 'employee:exists' }),
      linked('Terminate an employee', { stateRequires: ['employee:active'] }),
    )
    expect(countTestsTowardMax(plan, { savedProviders: [savedActive] })).toBe(1)
    // Without the saved test's links, nothing requires "Create an employee".
    expect(countTestsTowardMax(plan)).toBe(2)
  })

  it('counts every normal test when prerequisite tests are turned off', () => {
    const plan = planOf(
      linked('Create an employee', { stateId: 'employee:exists' }),
      linked('Terminate an employee', { stateRequires: ['employee:exists'] }),
    )
    expect(countTestsTowardMax(plan, { planPrerequisiteTests: false })).toBe(2)
  })

  it('leaves out a sign-in step the planner sent without its type, as the save infers it', () => {
    // No `type`: the save still makes "Sign in as admin" a sign-in step.
    const plan = planOf(
      { ...linked('Sign in as admin'), role: 'admin' },
      { ...linked('Search employees'), role: 'admin' },
    )
    expect(countTestsTowardMax(plan)).toBe(1)
    expect(shredPlan(plan).testCases.map(tc => tc.type)).toEqual(['fixture', 'test'])
  })

  it('reads the login roles the save reads, so an untagged sign-in step is left out too', () => {
    const plan = planOf(linked('Sign in as admin'), linked('Search employees'))
    const roles = ['admin']
    const savedTests = shredPlan(plan, roles).testCases.filter(tc => tc.type !== 'fixture').length
    expect(savedTests).toBe(1)
    expect(countTestsTowardMax(plan, { availableRoles: roles })).toBe(savedTests)
  })
})
