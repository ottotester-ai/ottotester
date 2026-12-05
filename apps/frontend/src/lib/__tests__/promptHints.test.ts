import { describe, it, expect } from 'vitest'
import { buildPromptHintExample, KIND_OF_TESTS } from '@/lib/promptHints'

describe('buildPromptHintExample', () => {
  it('domain without areas → a domain-flavored example', () => {
    expect(buildPromptHintExample('banking')).toBe(
      'Create happy-path test cases for the main flows of your banking app, plus a negative test for invalid input.',
    )
  })

  it('neither → the generic example, no "undefined" / empty fragments', () => {
    const out = buildPromptHintExample()
    expect(out).toMatch(/sign-in, search, and checkout/i)
    expect(out).not.toMatch(/undefined/)
    expect(out).not.toMatch(/your\s+app/i) // no empty domain slot
  })

  it('exposes the three coverage kinds with starter phrases', () => {
    expect(KIND_OF_TESTS.map(k => k.label)).toEqual(['Happy path', 'Negative', 'Edge cases'])
    expect(KIND_OF_TESTS[0].starter).toMatch(/^Create happy-path test cases for /)
  })
})
