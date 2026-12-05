/**
 * Schema-fragment + prompt-directive contract for the reasoning-first
 * rollout. The analyzer beachhead is the first consumer;
 * future per-agent PRs read this same fragment, so the contract here is
 * the single point that locks the cap, the required-ness, and the
 * directive language.
 */
import { describe, it, expect } from 'vitest'
import {
  REASONING_MAX_CHARS,
  reasoningField,
  reasoningFirstDirective,
} from '@server/application/agents/shared/index.js'
import { z } from 'zod'

describe('reasoningField', () => {
  it('accepts a short string under the cap', () => {
    const schema = z.object({ reasoning: reasoningField() })
    const parsed = schema.safeParse({ reasoning: 'Short brief reasoning.' })
    expect(parsed.success).toBe(true)
  })

  it('rejects an empty string (required-ness)', () => {
    const schema = z.object({ reasoning: reasoningField() })
    const parsed = schema.safeParse({ reasoning: '' })
    expect(parsed.success).toBe(false)
  })

  it('rejects a string exceeding REASONING_MAX_CHARS', () => {
    const schema = z.object({ reasoning: reasoningField() })
    const overCap = 'x'.repeat(REASONING_MAX_CHARS + 1)
    const parsed = schema.safeParse({ reasoning: overCap })
    expect(parsed.success).toBe(false)
  })

  it('accepts a string exactly at the cap (boundary)', () => {
    const schema = z.object({ reasoning: reasoningField() })
    const atCap = 'x'.repeat(REASONING_MAX_CHARS)
    const parsed = schema.safeParse({ reasoning: atCap })
    expect(parsed.success).toBe(true)
  })

  it('carries the locked field description (read by LLMs filling forced tools)', () => {
    const field = reasoningField()
    // Zod's `describe` stores the description in the schema definition.
    expect(field.description).toContain('2-4 sentences')
    expect(field.description).toContain(String(REASONING_MAX_CHARS))
    expect(field.description).toContain('BEFORE')
  })

  it('returns a fresh schema on each call (no aliasing)', () => {
    const a = reasoningField()
    const b = reasoningField()
    expect(a).not.toBe(b)
  })
})

describe('reasoningFirstDirective', () => {
  it('mentions the soft cap (2-4 sentences) and the hard cap', () => {
    const text = reasoningFirstDirective()
    expect(text).toMatch(/2-4 sentences/i)
    expect(text).toContain(String(REASONING_MAX_CHARS))
  })

  it('locks the field-order convention (first, then rest)', () => {
    const text = reasoningFirstDirective()
    expect(text).toMatch(/first|before/i)
    expect(text).toMatch(/reasoning/i)
  })

  it('names that the reasoning is persisted and reviewer-visible', () => {
    // Load-bearing: nudges the LLM to write reviewer-grade reasoning,
    // not internal-scratch reasoning. If a future edit softens this,
    // the persistence framing should remain visible.
    const text = reasoningFirstDirective()
    expect(text).toMatch(/persisted|reviewer|audit/i)
  })

  it('is stable across calls (no per-call interpolation)', () => {
    expect(reasoningFirstDirective()).toBe(reasoningFirstDirective())
  })
})
