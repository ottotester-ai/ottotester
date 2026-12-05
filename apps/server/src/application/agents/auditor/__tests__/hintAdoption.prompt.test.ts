/**
 * Hint-adoption auditor prompt tests.
 *
 * Two layers, mirroring `healer.prompt.test.ts`:
 *   - System prompt: the locked adoption-only rubric — stable opening,
 *     the "adoption only / not pass-fail" guardrail, the output shape.
 *   - User prompt: golden assertions on the template — the three judge
 *     inputs (pre-heal source, healed source, the injected-hint list).
 *
 * Plus a schema layer: the zod result schema accepts the `adoptions`
 * array of `{ hintId, adopted, reason }` verdicts.
 */
import { describe, it, expect } from 'vitest'
import {
  DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT,
  buildHintAdoptionJudgeUserPrompt,
  auditHintAdoptionSchema,
} from '@server/application/agents/auditor/stages/hintAdoption.prompt.js'

describe('DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT — adoption rubric', () => {
  it('starts with the stable opening sentence', () => {
    expect(
      DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT.startsWith(
        'You are an adjudicator of test-heal hint adoption.',
      ),
    ).toBe(true)
  })

  it('scopes the judge to adoption only — not pass/fail, not quality', () => {
    expect(DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT).toContain('You judge ADOPTION ONLY')
    expect(DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT).toContain(
      'Whether the healed test passes or fails',
    )
    // The guardrail explicitly tells the judge never to guess pass/fail.
    expect(DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT).toContain('never guess it')
  })

  it('instructs one verdict per injected hint with verbatim ids', () => {
    expect(DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT).toContain(
      'exactly one entry per injected hint',
    )
    expect(DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT).toContain('Do not invent hint ids')
  })

  it('tells the judge to default to not-adopted under uncertainty', () => {
    expect(DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT).toContain(
      'answer **not adopted**',
    )
  })

  it('names the submitAudit tool as the output channel', () => {
    expect(DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT).toContain('`submitAudit` tool')
  })
})

describe('buildHintAdoptionJudgeUserPrompt — template', () => {
  const baseInput = {
    testName: 'user can transfer funds',
    originalSource: "test('t', async () => { await page.click('.btn') })",
    healedSource: "test('t', async () => { await page.getByRole('button').click() })",
    injectedHints: [
      { hintId: 'hint-a', advice: 'Prefer getByRole over CSS selectors.', category: 'selector' },
      { hintId: 'hint-b', advice: 'Await network idle before asserting.' },
    ],
  }

  it('renders the test name in the header', () => {
    const prompt = buildHintAdoptionJudgeUserPrompt(baseInput)
    expect(prompt).toContain('# Heal to audit for hint adoption: user can transfer funds')
  })

  it('embeds both the pre-heal and healed source in fenced blocks', () => {
    const prompt = buildHintAdoptionJudgeUserPrompt(baseInput)
    expect(prompt).toContain('## Pre-heal test (the failing version)')
    expect(prompt).toContain("await page.click('.btn')")
    expect(prompt).toContain("## Healed test (the healer's final output)")
    expect(prompt).toContain("getByRole('button')")
  })

  it('renders one numbered block per injected hint with id, category, advice', () => {
    const prompt = buildHintAdoptionJudgeUserPrompt(baseInput)
    expect(prompt).toContain('### Hint 1')
    expect(prompt).toContain('- id: hint-a')
    expect(prompt).toContain('- category: selector')
    expect(prompt).toContain('- advice: Prefer getByRole over CSS selectors.')
    expect(prompt).toContain('### Hint 2')
    expect(prompt).toContain('- id: hint-b')
    expect(prompt).toContain('- advice: Await network idle before asserting.')
  })

  it('omits the category line when the hint has no category', () => {
    const prompt = buildHintAdoptionJudgeUserPrompt({
      ...baseInput,
      injectedHints: [{ hintId: 'hint-b', advice: 'Some advice.' }],
    })
    // The single hint has no category — no `- category:` line appears.
    expect(prompt).not.toContain('- category:')
    expect(prompt).toContain('- id: hint-b')
  })

  it('is a pure function — identical input yields identical output', () => {
    expect(buildHintAdoptionJudgeUserPrompt(baseInput)).toBe(
      buildHintAdoptionJudgeUserPrompt(baseInput),
    )
  })
})

describe('auditHintAdoptionSchema — structured output', () => {
  it('accepts a well-formed adoptions array', () => {
    const parsed = auditHintAdoptionSchema.parse({
      adoptions: [
        { hintId: 'hint-a', adopted: true, reason: 'getByRole was applied.' },
        { hintId: 'hint-b', adopted: false, reason: 'No network-idle wait added.' },
      ],
    })
    expect(parsed.adoptions).toHaveLength(2)
    expect(parsed.adoptions[0].adopted).toBe(true)
  })

  it('accepts an empty adoptions array', () => {
    expect(auditHintAdoptionSchema.parse({ adoptions: [] }).adoptions).toEqual([])
  })

  it('rejects a verdict missing the adopted boolean', () => {
    expect(() =>
      auditHintAdoptionSchema.parse({
        adoptions: [{ hintId: 'hint-a', reason: 'x' }],
      }),
    ).toThrow()
  })

  it('rejects a non-boolean adopted value', () => {
    expect(() =>
      auditHintAdoptionSchema.parse({
        adoptions: [{ hintId: 'hint-a', adopted: 'yes', reason: 'x' }],
      }),
    ).toThrow()
  })
})
