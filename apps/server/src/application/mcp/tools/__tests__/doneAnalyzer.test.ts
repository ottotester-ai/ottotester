/**
 * Schema contract for the analyzer's `done` tool (the tightened
 * schema, with the reasoning field first). Locks the field order, the
 * structured-fields shape, the back-compat factory mirror, and the
 * legacy-description derivation helper.
 */
import { describe, it, expect } from 'vitest'
import {
  analyzerDoneInputSchema,
  analyzerHintSchema,
  deriveDescriptionFromStructured,
  evidenceCitationSchema,
  getAnalyzerDoneTool,
  type AnalyzerHint,
} from '@server/application/mcp/tools/done.analyzer.js'
import { REASONING_MAX_CHARS } from '@server/application/agents/shared/index.js'

describe('analyzerDoneInputSchema', () => {
  it('requires the `reasoning` field FIRST in the schema declaration', () => {
    // Field-order matters for LLM forced-tool behavior. Zod's shape
    // exposes fields in declaration order — assert `reasoning` is the
    // very first key so a future edit that re-orders the schema is
    // caught by the test.
    const keys = Object.keys(analyzerDoneInputSchema.shape)
    expect(keys[0]).toBe('reasoning')
  })

  it('accepts the full structured-extraction payload', () => {
    const payload = {
      reasoning: 'Failure points to selector ambiguity; role-based locator fixes cleanly.',
      hints: [
        {
          category: 'selector',
          insight: 'use getByRole over CSS',
          evidenceCitation: { failureIndex: 1, line: 42 },
          generalizabilityScope: 'this-application',
          antiPatternStructured: 'do not use .submit-btn — strict-mode resolves to siblings',
          sourceTest: 'login',
        },
      ],
      summary: 'one hint extracted',
    }
    const parsed = analyzerDoneInputSchema.safeParse(payload)
    expect(parsed.success).toBe(true)
  })

  it('rejects reasoning over the hard cap', () => {
    const payload = {
      reasoning: 'x'.repeat(REASONING_MAX_CHARS + 1),
      hints: [],
      summary: 's',
    }
    const parsed = analyzerDoneInputSchema.safeParse(payload)
    expect(parsed.success).toBe(false)
  })

  it('rejects a hint missing the required structured fields', () => {
    const payload = {
      reasoning: 'r',
      hints: [
        // Missing `insight`, `evidenceCitation`, `generalizabilityScope`.
        { category: 'selector', sourceTest: 'login' },
      ],
      summary: 's',
    }
    const parsed = analyzerDoneInputSchema.safeParse(payload)
    expect(parsed.success).toBe(false)
  })
})

describe('evidenceCitationSchema', () => {
  it('accepts a citation with at least one field set', () => {
    expect(evidenceCitationSchema.safeParse({ failureIndex: 1 }).success).toBe(true)
    expect(evidenceCitationSchema.safeParse({ freeform: 'page snapshot' }).success).toBe(true)
    expect(evidenceCitationSchema.safeParse({ traceEventIndex: 3 }).success).toBe(true)
  })

  it('rejects an empty citation (no field set)', () => {
    expect(evidenceCitationSchema.safeParse({}).success).toBe(false)
  })

  it('rejects negative indices', () => {
    expect(evidenceCitationSchema.safeParse({ failureIndex: -1 }).success).toBe(false)
  })

  it('rejects zero on 1-based indices (no "unknown" sentinel in the auditable signal)', () => {
    // The schema previously allowed 0 via
    // `.min(0)` for typed indices documented as 1-based, letting the
    // model emit meaningless "0" citations that passed validation.
    // The fix tightens to `.min(1)` for every typed index; the
    // analyzer omits the field when unsure instead.
    expect(evidenceCitationSchema.safeParse({ failureIndex: 0 }).success).toBe(false)
    expect(evidenceCitationSchema.safeParse({ line: 0 }).success).toBe(false)
    expect(evidenceCitationSchema.safeParse({ screenshotFrame: 0 }).success).toBe(false)
    expect(evidenceCitationSchema.safeParse({ traceEventIndex: 0 }).success).toBe(false)
  })
})

describe('analyzerHintSchema (legacy back-compat)', () => {
  it('accepts the legacy `description` shape (operator-edited prompts that drop the structured fields)', () => {
    // The structured fields stay required at the schema level — but
    // the legacy `description` + `antipattern` fields are present
    // (optional) for callers that haven't migrated. This test
    // documents the migration window: the schema is strict, but
    // optional legacy fields don't break it.
    const payload = {
      category: 'selector',
      insight: 'still required',
      evidenceCitation: { failureIndex: 1 },
      generalizabilityScope: 'this-test',
      description: 'legacy free-form',
      antipattern: 'legacy antipattern',
      sourceTest: 'login',
    }
    expect(analyzerHintSchema.safeParse(payload).success).toBe(true)
  })
})

describe('deriveDescriptionFromStructured', () => {
  it('returns ONLY the insight (no antipattern inlining) — antipattern is rendered separately via the `antipattern` field', () => {
    // Pre-fix the function returned "<insight> (avoid: <anti>)" and
    // the extractor ALSO set `antipattern` on the candidate, causing
    // duplicate "(avoid: ...)" output in the formatter and double-
    // weighted antipattern text in the lexical index. Post-fix the
    // antipattern stays out of this string entirely.
    const hint: AnalyzerHint = {
      category: 'selector',
      insight: 'use getByRole',
      antiPatternStructured: 'do not use CSS',
      evidenceCitation: { failureIndex: 1 },
      generalizabilityScope: 'this-test',
      sourceTest: 'login',
    }
    expect(deriveDescriptionFromStructured(hint)).toBe('use getByRole')
  })

  it('renders insight alone when no antipattern is set', () => {
    const hint: AnalyzerHint = {
      category: 'selector',
      insight: 'use getByRole',
      evidenceCitation: { failureIndex: 1 },
      generalizabilityScope: 'this-test',
      sourceTest: 'login',
    }
    expect(deriveDescriptionFromStructured(hint)).toBe('use getByRole')
  })

  it('falls back to the legacy `description` when `insight` is absent (older shape)', () => {
    const hint = {
      category: 'selector',
      description: 'legacy free-form advice',
      sourceTest: 'login',
    } as unknown as AnalyzerHint
    expect(deriveDescriptionFromStructured(hint)).toBe('legacy free-form advice')
  })

  it('returns empty string when neither insight nor description is present', () => {
    const hint = {
      category: 'selector',
      sourceTest: 'login',
    } as unknown as AnalyzerHint
    expect(deriveDescriptionFromStructured(hint)).toBe('')
  })
})

describe('getAnalyzerDoneTool (legacy back-compat factory)', () => {
  it('lists `reasoning` as the first parameter key + required', () => {
    const tool = getAnalyzerDoneTool()
    const props = tool.function.parameters.properties
    expect(Object.keys(props)[0]).toBe('reasoning')
    expect(tool.function.parameters.required).toContain('reasoning')
  })

  it('lists the structured fields as required on each hint item', () => {
    const tool = getAnalyzerDoneTool()
    const itemRequired = (
      tool.function.parameters.properties as Record<
        string,
        { items?: { required?: string[] } }
      >
    ).hints.items?.required
    expect(itemRequired).toEqual(
      expect.arrayContaining(['category', 'insight', 'evidenceCitation', 'generalizabilityScope', 'sourceTest']),
    )
  })
})
