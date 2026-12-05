/**
 * proposeCandidates output schema — backgroundContext truncation.
 *
 * The proposer validates the model's response against `ProposerOutputSchema`.
 * `backgroundContext` is a NON-load-bearing planner-context summary; a hard
 * length cap used to reject the WHOLE response — discarding every valid
 * candidate — whenever the model overshot 500 chars, which it does reliably
 * for content-dense docs. These tests pin the fix: an over-long summary is
 * TRUNCATED, never rejected, so candidates always survive, while genuine
 * candidate-shape violations still fail.
 *
 * Mocks the LLM gate + resolver + prompt builders only to cut the transitive
 * `@sentry/node` import so this runs locally (same reason as the sibling
 * orgModels test); the schema itself is exercised for real.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('@server/infrastructure/llm/index.js', () => ({ callLlm: vi.fn() }))
vi.mock('@server/application/agents/resolveAgentConfig.js', () => ({
  resolveAgentConfig: vi.fn(),
}))
vi.mock('@server/application/candidateProposer/proposerPrompt.js', () => ({
  buildProposerSystemPrompt: vi.fn(),
  buildProposerUserPrompt: vi.fn(),
  PROPOSER_VERSION: 'propose-candidates@2',
}))

const { ProposerOutputSchema } = await import(
  '@server/application/candidateProposer/proposeCandidates.js'
)
const { toStrictOutputSchema } = await import('@server/infrastructure/llm/strictOutputSchema.js')
const { computeCandidateContentHash } = await import(
  '@server/domain/candidateTests/candidateTestRepository.js'
)

const validCandidate = {
  name: 'Search all databases by default',
  description: 'Verifies all three databases are selected by default.',
  intent: 'happy-path' as const,
  tags: ['search', 'validation'],
}

describe('ProposerOutputSchema — backgroundContext', () => {
  it('truncates an over-long backgroundContext to 500 chars and keeps every candidate', () => {
    // The real failure: a ~1000-char summary rejected 41 valid candidates.
    const parsed = ProposerOutputSchema.parse({
      candidates: [validCandidate, validCandidate, validCandidate],
      backgroundContext: 'x'.repeat(1000),
    })
    expect(parsed.candidates).toHaveLength(3)
    expect(parsed.backgroundContext).toHaveLength(500)
    expect(parsed.backgroundContext).toBe('x'.repeat(500))
  })

  it('leaves a within-budget backgroundContext unchanged', () => {
    const parsed = ProposerOutputSchema.parse({
      candidates: [validCandidate],
      backgroundContext: 'short summary',
    })
    expect(parsed.backgroundContext).toBe('short summary')
  })

  it("defaults an absent backgroundContext to '' (no background captured)", () => {
    const parsed = ProposerOutputSchema.parse({ candidates: [validCandidate] })
    expect(parsed.backgroundContext).toBe('')
    expect(parsed.candidates).toHaveLength(1)
  })

  it('still rejects a genuinely invalid candidate (out-of-enum tag) even with a long summary — validation intact', () => {
    const bad = ProposerOutputSchema.safeParse({
      candidates: [{ ...validCandidate, tags: ['not-a-real-tag'] }],
      backgroundContext: 'x'.repeat(1000),
    })
    expect(bad.success).toBe(false)
  })

  it('rejects a candidate with no intent — intent is REQUIRED', () => {
    const { intent: _omit, ...noIntent } = validCandidate
    const bad = ProposerOutputSchema.safeParse({ candidates: [noIntent] })
    expect(bad.success).toBe(false)
  })

  it('rejects a candidate carrying a folded-away intent (validation)', () => {
    const bad = ProposerOutputSchema.safeParse({
      candidates: [{ ...validCandidate, intent: 'validation' }],
    })
    expect(bad.success).toBe(false)
  })
})

describe('ProposerOutputSchema — what the document counts as never fails a read', () => {
  // Through the gate's own validator, which is the path a real model
  // answer takes: nulls stripped, then this schema parses.
  const read = (v: unknown) =>
    (toStrictOutputSchema(ProposerOutputSchema) as {
      validate: (v: unknown) => { success: boolean; value?: Record<string, unknown> }
    }).validate(v)

  it('keeps a valid kind and its reason', () => {
    const r = read({
      candidates: [validCandidate],
      documentKind: 'requirements',
      documentKindReason: 'it lists numbered acceptance criteria',
    })
    expect(r.success).toBe(true)
    expect(r.value?.documentKind).toBe('requirements')
    expect(r.value?.documentKindReason).toBe('it lists numbered acceptance criteria')
  })

  it('drops an unknown kind and keeps every test idea', () => {
    const r = read({
      candidates: [validCandidate, validCandidate],
      documentKind: 'user-manual',
      documentKindReason: 'whatever',
    })
    expect(r.success).toBe(true)
    expect(r.value?.candidates).toHaveLength(2)
    expect(r.value?.documentKind).toBeUndefined()
  })

  it('drops the whole suggestion when the reason is not a string, and keeps every test idea', () => {
    for (const documentKindReason of [{ x: 1 }, 42, ['a reason']]) {
      const r = read({ candidates: [validCandidate, validCandidate], documentKind: 'defects', documentKindReason })
      expect(r.success).toBe(true)
      expect(r.value?.candidates).toHaveLength(2)
      expect(r.value && 'documentKind' in r.value).toBe(false)
      expect(r.value && 'documentKindReason' in r.value).toBe(false)
    }
  })

  it('keeps a kind that came without a reason, or with a blank one', () => {
    for (const v of [
      { candidates: [validCandidate], documentKind: 'defects' },
      { candidates: [validCandidate], documentKind: 'defects', documentKindReason: null },
      { candidates: [validCandidate], documentKind: 'defects', documentKindReason: '   ' },
    ]) {
      const r = read(v)
      expect(r.success).toBe(true)
      expect(r.value?.documentKind).toBe('defects')
      expect(r.value && 'documentKindReason' in r.value).toBe(false)
    }
  })

  it('cuts a long reason to 160 characters', () => {
    const long = read({ candidates: [validCandidate], documentKind: 'reference', documentKindReason: 'y'.repeat(500) })
    expect(long.value?.documentKindReason).toBe('y'.repeat(160))
  })

  it('reads a model that sent null or left both fields out as no suggestion', () => {
    for (const v of [
      { candidates: [validCandidate], documentKind: null, documentKindReason: null },
      { candidates: [validCandidate] },
    ]) {
      const r = read(v)
      expect(r.success).toBe(true)
      expect(r.value?.documentKind).toBeUndefined()
      expect(r.value?.documentKindReason).toBeUndefined()
    }
  })

  it('offers the model only the three kinds on the wire', () => {
    const wire = (toStrictOutputSchema(ProposerOutputSchema) as { jsonSchema: Record<string, unknown> }).jsonSchema
    expect(JSON.stringify(wire)).toContain('"enum":["requirements","defects","reference"]')
  })
})

describe('ProposerOutputSchema — a model that sends null instead of leaving a field out', () => {
  // The gate sends this schema with every field required, so a model held to
  // that (OpenAI) answers null where Claude used to leave the field out. The
  // two must save the same tests with the same duplicate-detection
  // fingerprint, or re-proposing a document would duplicate its tests.
  const read = (v: unknown) =>
    (toStrictOutputSchema(ProposerOutputSchema) as {
      validate: (v: unknown) => { success: boolean; value?: unknown }
    }).validate(v)

  const leftOut = {
    candidates: [{
      ...validCandidate,
      steps: [
        { perform: 'Open Basic Search', expect: [{ kind: 'freeform', description: 'the search form shows' }] },
        { expect: [{ kind: 'freeform', description: 'all databases are ticked' }] },
      ],
    }],
  }
  const nulls = {
    candidates: [{
      ...validCandidate,
      preconditions: null,
      sourceSectionTitle: null,
      steps: [
        { perform: 'Open Basic Search', expect: [{ kind: 'freeform', description: 'the search form shows' }] },
        { perform: null, expect: [{ kind: 'freeform', description: 'all databases are ticked' }] },
      ],
    }],
    backgroundContext: null,
  }

  it('reads both answers into exactly what today’s parse of the left-out answer gives', () => {
    const today = ProposerOutputSchema.parse(leftOut)
    const a = read(leftOut)
    const b = read(nulls)
    expect(a.success && b.success).toBe(true)
    expect(a.value).toStrictEqual(today)
    expect(b.value).toStrictEqual(today)
  })

  it('gives both the same fingerprint', () => {
    const fingerprint = (v: unknown) => {
      const c = (v as { candidates: Array<{ name: string; description: string; steps?: never }> }).candidates[0]!
      return computeCandidateContentHash({ name: c.name, description: c.description, steps: c.steps })
    }
    expect(fingerprint(read(nulls).value)).toBe(fingerprint(read(leftOut).value))
  })

  it('reads a null step list as no steps, which the planner fills in', () => {
    const r = read({ candidates: [{ ...validCandidate, steps: null }], backgroundContext: 'x' })
    expect(r.value).toStrictEqual({ candidates: [validCandidate], backgroundContext: 'x' })
  })
})

describe('ProposerOutputSchema — the document parts never fail a read', () => {
  const read = (v: unknown) =>
    (toStrictOutputSchema(ProposerOutputSchema) as {
      validate: (v: unknown) => { success: boolean; value?: { candidates: Array<Record<string, unknown>>; parts?: unknown } }
    }).validate(v)

  it('keeps a valid parts list and each idea\'s part index', () => {
    const r = read({ candidates: [{ ...validCandidate, partIndex: 1 }], parts: [{ title: 'A' }, { title: 'B' }] })
    expect(r.success).toBe(true)
    expect(r.value?.parts).toEqual([{ title: 'A' }, { title: 'B' }])
    expect(r.value?.candidates[0]?.partIndex).toBe(1)
  })

  it('drops a malformed parts list or part index and keeps every test idea', () => {
    for (const v of [
      { candidates: [validCandidate, validCandidate], parts: 'Search options' },
      { candidates: [validCandidate, validCandidate], parts: [{ title: 7 }] },
      { candidates: [{ ...validCandidate, partIndex: 'first' }, { ...validCandidate, partIndex: 1.5 }] },
    ]) {
      const r = read(v)
      expect(r.success).toBe(true)
      expect(r.value?.candidates).toHaveLength(2)
      expect(r.value?.parts).toBeUndefined()
      for (const c of r.value!.candidates) expect(c.partIndex).toBeUndefined()
    }
  })

  it('asks the model for the parts and a part index on the wire', () => {
    const wire = JSON.stringify((toStrictOutputSchema(ProposerOutputSchema) as { jsonSchema: Record<string, unknown> }).jsonSchema)
    expect(wire).toContain('"parts"')
    expect(wire).toContain('"partIndex"')
  })
})
