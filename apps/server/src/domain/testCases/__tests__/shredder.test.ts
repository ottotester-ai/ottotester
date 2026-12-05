/**
 * Regression coverage for the planner → TestCase data path. The system
 * prompt rubric requires the planner to articulate,
 * in each test's description, what defect the test would catch. For
 * that requirement to be observable downstream — by a future plan
 * critic, by the UI, by a rubric audit — the description has to survive
 * `shredPlan`'s flattening into ShreddedTestCase. These tests pin that
 * end-to-end.
 */
import { describe, it, expect } from 'vitest'
import { shredPlan, normalizeExpect } from '@server/domain/testCases/dispatcher.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'

describe('shredPlan — description survives the LLM → TestCase data path', () => {
  it('persists a planner-supplied description on each ShreddedTestCase', () => {
    const plan: PlaywrightPlan = {
      overview: 'Search-only smoke for the test app.',
      suites: [
        {
          name: 'Search',
          tests: [
            {
              name: 'Search by keyword returns matching results',
              file: 'tests/search/search-by-keyword.spec.ts',
              description: 'Catches a regression where the search ignores the keyword and returns the unfiltered list.',
              steps: [
                { perform: 'Navigate to /search', expect: [] },
                { perform: 'Enter "transportation" in the search field and submit', expect: ['the first result title contains "transportation"'] },
              ],
            } as any,
            {
              name: 'Search with an unlikely query shows the no-results state',
              file: 'tests/search/no-results.spec.ts',
              description: 'Catches a regression where the no-results state is not rendered for queries that match nothing.',
              steps: [
                { perform: 'Navigate to /search', expect: [] },
                { perform: 'Enter "zxqv-not-real-12345" and submit', expect: ['the no-results message is visible'] },
              ],
            } as any,
          ],
        },
      ],
    }

    const result = shredPlan(plan)

    expect(result.testCases).toHaveLength(2)
    expect(result.testCases[0].description).toMatch(/ignores the keyword/)
    expect(result.testCases[1].description).toMatch(/no-results state is not rendered/)
  })

  it('falls back to empty description when the planner omits it (older plans)', () => {
    // Older plans predate the description field. shredPlan must remain
    // backward-compatible.
    const plan: PlaywrightPlan = {
      suites: [
        {
          name: 'Legacy',
          tests: [
            {
              name: 'Legacy test without description',
              file: 'tests/legacy.spec.ts',
              steps: [{ perform: 'Navigate to /', expect: [] }],
            },
          ],
        },
      ],
    }

    const result = shredPlan(plan)

    expect(result.testCases).toHaveLength(1)
    expect(result.testCases[0].description).toBe('')
  })

  it('treats a non-string description as missing rather than coercing', () => {
    // Defensive: an LLM that emits `description: null` or `description: 42`
    // should not crash the shredder or persist a bogus value.
    const plan: PlaywrightPlan = {
      suites: [
        {
          name: 'Suite',
          tests: [
            {
              name: 'Test with null description',
              file: 'tests/test1.spec.ts',
              description: null as unknown as string,
              steps: [{ perform: 'Navigate to /', expect: [] }],
            } as any,
            {
              name: 'Test with numeric description',
              file: 'tests/test2.spec.ts',
              description: 42 as unknown as string,
              steps: [{ perform: 'Navigate to /', expect: [] }],
            } as any,
          ],
        },
      ],
    }

    const result = shredPlan(plan)

    expect(result.testCases[0].description).toBe('')
    expect(result.testCases[1].description).toBe('')
  })
})

describe('done.planner tool schema — description is required', () => {
  // Regression: the planner's `done` tool must declare description so
  // structured-output models surface it. Without this, the LLM emits a
  // description in its reasoning but the tool call drops it. The
  // schema-level required list is the load-bearing piece.
  it('lists description in the per-test required fields', async () => {
    const { getPlannerDoneTool } = await import('@server/application/mcp/tools/done.planner.js')
    const tool = getPlannerDoneTool()

    const testItemSchema = (tool.function.parameters as any).properties.plan.properties.suites.items.properties.tests.items
    expect(testItemSchema.required).toContain('description')
    expect(testItemSchema.properties.description).toBeDefined()
    expect(testItemSchema.properties.description.type).toBe('string')
  })

  // Intent is OPTIONAL in the schema (planner may omit; the
  // shredder falls back to inferIntent for backward compat with older
  // plans) but the field's enum must list every value the dispatcher's
  // TestIntent type accepts. A drift here would let the LLM emit a
  // value the dispatcher silently rejects.
  it('declares intent as an optional enum with the three TestIntent values', async () => {
    const { getPlannerDoneTool } = await import('@server/application/mcp/tools/done.planner.js')
    const tool = getPlannerDoneTool()

    const testItemSchema = (tool.function.parameters as any).properties.plan.properties.suites.items.properties.tests.items
    expect(testItemSchema.required).not.toContain('intent')
    expect(testItemSchema.properties.intent).toBeDefined()
    expect(testItemSchema.properties.intent.enum).toEqual([
      'happy-path',
      'negative',
      'edge-case',
    ])
  })

  // The legacy OpenAI tool shape and the new AI-SDK zod schema are
  // maintained side by side during a staged migration. This test pins
  // the zod path so the two can't silently drift — same enum, same
  // optionality.
  it('AI-SDK zod schema accepts the three enum values, rejects others, and treats intent as optional', async () => {
    const { plannerDoneInputSchema } = await import('@server/application/mcp/tools/done.planner.js')

    const baseTest = {
      name: 'Test',
      file: 'tests/x.spec.ts',
      description: 'Catches regression',
      steps: [{ perform: 'Navigate', expect: [] }],
    }
    const wrap = (test: unknown) => ({ plan: { overview: 'o', suites: [{ name: 's', tests: [test] }] }, summary: 's' })

    // Each of the three values parses. `validation`/`error-handling` folded
    // into `negative` and are no longer accepted.
    for (const intent of ['happy-path', 'negative', 'edge-case']) {
      expect(plannerDoneInputSchema.safeParse(wrap({ ...baseTest, intent })).success).toBe(true)
    }
    expect(plannerDoneInputSchema.safeParse(wrap({ ...baseTest, intent: 'validation' })).success).toBe(false)
    // A value outside the enum is rejected.
    expect(plannerDoneInputSchema.safeParse(wrap({ ...baseTest, intent: 'happy' })).success).toBe(false)
    expect(plannerDoneInputSchema.safeParse(wrap({ ...baseTest, intent: 'positive' })).success).toBe(false)
    // Absent intent is valid (optional).
    expect(plannerDoneInputSchema.safeParse(wrap(baseTest)).success).toBe(true)
  })
})

describe('shredPlan — planner-emitted intent', () => {
  // Pin the override semantics: when the planner emits intent, the
  // dispatcher uses it directly. When absent, the dispatcher falls back
  // to inferIntent's regex heuristic. The fallback is the safety net
  // for older plans whose schema didn't include the field.
  it('uses planner-emitted intent verbatim, ignoring what inference would have picked', () => {
    const plan: PlaywrightPlan = {
      suites: [
        {
          name: 'Records',
          tests: [
            {
              name: 'Admin can create a record',
              file: 'tests/records/create.spec.ts',
              // Name + steps read as happy-path; planner explicitly
              // tagged this one as edge-case. Override must win.
              intent: 'edge-case',
              steps: [
                { perform: 'Navigate to /records/new', expect: [] },
                { perform: 'Fill the title field with a 255-character value', expect: [{ kind: 'freeform', text: 'record appears in the list' }] },
              ],
            },
          ],
        },
      ],
    }

    const result = shredPlan(plan)
    expect(result.testCases[0].intent).toBe('edge-case')
  })

  it('falls back to inferIntent when the planner omits intent (older plans)', () => {
    // Test name contains "invalid" — inferIntent's heuristic returns
    // 'negative'. Without a planner-emitted override, the fallback path
    // produces that classification.
    const plan: PlaywrightPlan = {
      suites: [
        {
          name: 'Records',
          tests: [
            {
              name: 'Create rejects an invalid title',
              file: 'tests/records/invalid.spec.ts',
              steps: [
                { perform: 'Navigate to /records/new', expect: [] },
                { perform: 'Fill the title field with an empty string and submit', expect: [{ kind: 'freeform', text: 'error message visible' }] },
              ],
            },
          ],
        },
      ],
    }

    const result = shredPlan(plan)
    expect(result.testCases[0].intent).toBe('negative')
  })
})

describe('normalizeExpect — strict typed-assertion validation', () => {
  it('wraps a stray bare string as a freeform clause (lossless)', () => {
    expect(normalizeExpect(['URL contains ?q=lighthouse'])).toEqual([
      { kind: 'freeform', text: 'URL contains ?q=lighthouse' },
    ])
  })

  it('passes a well-formed typed clause through untouched', () => {
    const clause = { kind: 'url_matches', pattern: '?q=lighthouse' }
    expect(normalizeExpect([clause])).toEqual([clause])
  })

  it('skips a clause missing its kind-specific field', () => {
    // `{ kind: 'visible' }` has no `target` / `value` — genuinely
    // malformed, dropped rather than passed through.
    expect(normalizeExpect([{ kind: 'visible' }])).toEqual([])
  })

  it('skips a clause carrying a stray field for its kind', () => {
    // url_matches uses `pattern`, not `target` — the strict schema rejects it.
    expect(normalizeExpect([{ kind: 'url_matches', pattern: '/y', target: 'x' }])).toEqual([])
  })

  it('skips a clause with an unknown kind', () => {
    expect(normalizeExpect([{ kind: 'sparkles', target: 'x', value: true }])).toEqual([])
  })
})

// Structured provenance for stateRequires.
// The shredder must extract the parallel provenance array, defensively
// filter malformed entries, and trim/normalize the inputs.
describe('shredPlan — state-requires provenance', () => {
  function planWith(test: Record<string, unknown>): PlaywrightPlan {
    return {
      suites: [
        {
          name: 'S',
          tests: [{
            name: 't',
            file: 't.spec.ts',
            steps: [{ perform: 'Navigate to /', expect: [] }],
            ...test,
          } as any],
        },
      ],
    }
  }

  it('extracts a well-formed provenance entry verbatim', () => {
    const plan = planWith({
      stateRequires: ['newsletter:subscribed'],
      stateRequiresProvenance: [
        {
          stateId: 'newsletter:subscribed',
          source: 'refDoc',
          confidence: 'high',
          rationale: 'PRD section 3.2: Subscriptions are unique per email address',
        },
      ],
    })
    const result = shredPlan(plan)
    expect(result.testCases[0].stateRequiresProvenance).toEqual([
      {
        stateId: 'newsletter:subscribed',
        source: 'refDoc',
        confidence: 'high',
        rationale: 'PRD section 3.2: Subscriptions are unique per email address',
      },
    ])
  })

  it('preserves multiple provenance entries (one per stateRequires)', () => {
    const plan = planWith({
      stateRequires: ['order:paid', 'cart:has-items'],
      stateRequiresProvenance: [
        { stateId: 'order:paid', source: 'heuristic', confidence: 'medium', rationale: 'verb: ship' },
        { stateId: 'cart:has-items', source: 'refDoc', confidence: 'high', rationale: 'doc cited' },
      ],
    })
    const result = shredPlan(plan)
    expect(result.testCases[0].stateRequiresProvenance).toHaveLength(2)
  })

  it('drops a provenance entry with no stateId', () => {
    const plan = planWith({
      stateRequires: ['order:paid'],
      stateRequiresProvenance: [
        { stateId: '', source: 'refDoc', confidence: 'high', rationale: 'missing id' },
        { stateId: 'order:paid', source: 'refDoc', confidence: 'high', rationale: 'real' },
      ],
    })
    const result = shredPlan(plan)
    expect(result.testCases[0].stateRequiresProvenance).toHaveLength(1)
    expect(result.testCases[0].stateRequiresProvenance![0].stateId).toBe('order:paid')
  })

  it('drops a provenance entry with an invalid source (resulting empty array prunes to undefined)', () => {
    const plan = planWith({
      stateRequires: ['order:paid'],
      stateRequiresProvenance: [
        { stateId: 'order:paid', source: 'magic', confidence: 'high', rationale: 'invalid source' },
      ],
    })
    const result = shredPlan(plan)
    // The single malformed entry is dropped → empty array → pruned
    // to `undefined` by createTestCase (matches the "no provenance"
    // framing, parallel to the empty-array case below).
    expect(result.testCases[0].stateRequiresProvenance).toBeUndefined()
  })

  it("defaults invalid confidence to 'low' rather than dropping", () => {
    const plan = planWith({
      stateRequires: ['order:paid'],
      stateRequiresProvenance: [
        { stateId: 'order:paid', source: 'heuristic', confidence: 'wild', rationale: 'unknown level' },
      ],
    })
    const result = shredPlan(plan)
    expect(result.testCases[0].stateRequiresProvenance).toEqual([
      { stateId: 'order:paid', source: 'heuristic', confidence: 'low', rationale: 'unknown level' },
    ])
  })

  it('keeps an entry even with empty rationale (auditor flags low-quality provenance, not shredder)', () => {
    const plan = planWith({
      stateRequires: ['order:paid'],
      stateRequiresProvenance: [
        { stateId: 'order:paid', source: 'heuristic', confidence: 'low', rationale: '' },
      ],
    })
    const result = shredPlan(plan)
    expect(result.testCases[0].stateRequiresProvenance).toHaveLength(1)
  })

  it('omits the provenance field entirely when planner emits none', () => {
    const plan = planWith({
      stateRequires: ['order:paid'],
      // no stateRequiresProvenance
    })
    const result = shredPlan(plan)
    expect(result.testCases[0].stateRequiresProvenance).toBeUndefined()
  })

  it('drops the provenance field when planner emits an empty array (matches "no provenance" framing)', () => {
    const plan = planWith({
      stateRequires: ['order:paid'],
      stateRequiresProvenance: [],
    })
    const result = shredPlan(plan)
    expect(result.testCases[0].stateRequiresProvenance).toBeUndefined()
  })

  it('trims whitespace-padded stateId in a provenance entry', () => {
    const plan = planWith({
      stateRequires: ['order:paid'],
      stateRequiresProvenance: [
        { stateId: '  order:paid  ', source: 'refDoc', confidence: 'high', rationale: 'whitespace test' },
      ],
    })
    const result = shredPlan(plan)
    expect(result.testCases[0].stateRequiresProvenance![0].stateId).toBe('order:paid')
  })

  it("drops provenance entries whose stateId isn't in stateRequires (parallel-array contract)", () => {
    // Provenance is described as
    // "parallel to stateRequires" — entries for stateIds NOT in
    // stateRequires are noise (the planner emitted them by
    // mistake) and silently dropped.
    const plan = planWith({
      stateRequires: ['order:paid'],
      stateRequiresProvenance: [
        { stateId: 'order:paid', source: 'refDoc', confidence: 'high', rationale: 'real' },
        { stateId: 'newsletter:subscribed', source: 'heuristic', confidence: 'medium', rationale: 'unrelated' },
      ],
    })
    const result = shredPlan(plan)
    expect(result.testCases[0].stateRequiresProvenance).toHaveLength(1)
    expect(result.testCases[0].stateRequiresProvenance![0].stateId).toBe('order:paid')
  })

  it('drops provenance entirely when stateRequires is missing (no parallel array exists)', () => {
    // Provenance carried forward
    // without a corresponding stateRequires array would mislead
    // the auditor. Drop the whole thing.
    const plan = planWith({
      // no stateRequires
      stateRequiresProvenance: [
        { stateId: 'order:paid', source: 'refDoc', confidence: 'high', rationale: 'orphan' },
      ],
    })
    const result = shredPlan(plan)
    expect(result.testCases[0].stateRequiresProvenance).toBeUndefined()
  })

  it('drops provenance entirely when stateRequires is empty (parallel-to-nothing case)', () => {
    const plan = planWith({
      stateRequires: [],
      stateRequiresProvenance: [
        { stateId: 'order:paid', source: 'refDoc', confidence: 'high', rationale: 'orphan' },
      ],
    })
    const result = shredPlan(plan)
    expect(result.testCases[0].stateRequiresProvenance).toBeUndefined()
  })
})

describe('shredPlan — planner-prompt verb heuristics surface as detection signals', () => {
  // We're not testing the LLM's behavior here — we're testing that
  // the shredder accepts and round-trips a `source: 'heuristic'`
  // value. The prompt instructs the planner to emit this when the
  // detection signal was a verb/name pattern.
  it("accepts source='heuristic' verbatim", () => {
    const plan: PlaywrightPlan = {
      suites: [{
        name: 'S',
        tests: [{
          name: 'Subscribe to newsletter',
          file: 't.spec.ts',
          stateRequires: ['newsletter:subscribed'],
          stateRequiresProvenance: [
            { stateId: 'newsletter:subscribed', source: 'heuristic', confidence: 'medium', rationale: 'verb signal: subscribe' },
          ],
          steps: [{ perform: 'Navigate to /newsletter', expect: [] }],
        } as any],
      }],
    }
    const result = shredPlan(plan)
    expect(result.testCases[0].stateRequiresProvenance![0].source).toBe('heuristic')
  })
})

describe('shredPlan — no-login role guard', () => {
  function planWithRole(role: unknown, name = 'Search stopword in document body'): PlaywrightPlan {
    return {
      suites: [
        {
          name: 'Search',
          tests: [{
            name,
            file: 'tests/search/x.spec.ts',
            description: 'x',
            role,
            steps: [{ perform: 'Navigate to /basic', expect: [] }],
          } as any],
        },
      ],
    }
  }

  it('blanks a "no login" word the planner wrote into role → unauthenticated test', () => {
    for (const word of ['anonymous', 'Anonymous', 'guest', 'public', 'signed-out', 'no auth']) {
      const result = shredPlan(planWithRole(word))
      expect(result.testCases[0].role, `role=${word}`).toBeUndefined()
    }
  })

  it('carve-out: honors the word when a saved credential RESOLVES to it (case-insensitive)', () => {
    // A variant that literally has a "Guest" credential means the planner's
    // "guest" is a real role, not the no-login sentinel. normalizeRole folds
    // case, so "guest" resolves to the saved "Guest" and the role is kept.
    const result = shredPlan(planWithRole('guest'), ['Guest'])
    expect(result.testCases[0].role).toBe('guest')
  })

  it('carve-out uses the resolution key: a saved credential differing by spaces/hyphens does NOT resolve, so the test is signed-out', () => {
    // normalizeRole keeps internal whitespace significant, so a saved
    // "signed out" credential does NOT resolve to a "signed-out" role.
    // Keeping the role would leave a test that can't find its credential at
    // runtime; treat it as unauthenticated instead.
    const result = shredPlan(planWithRole('signed-out'), ['signed out'])
    expect(result.testCases[0].role).toBeUndefined()
  })

  it('leaves a real role untouched', () => {
    const result = shredPlan(planWithRole('Applicant'), ['Applicant'])
    expect(result.testCases[0].role).toBe('Applicant')
  })

  it('does NOT blank the deliberately-excluded words (user/default read like real roles)', () => {
    expect(shredPlan(planWithRole('user')).testCases[0].role).toBe('user')
    expect(shredPlan(planWithRole('default')).testCases[0].role).toBe('default')
  })
})

