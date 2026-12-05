/**
 * The per-document allowed-kinds validator.
 *
 * The choice moved off the application onto each document, so the old
 * app-level parse/changed semantics are gone. This validates the body of
 * PATCH /:id/reference-docs/:docId: `null` clears the override, a
 * non-empty array of valid kinds overrides, and anything else is refused.
 * Unlike the old app-level control, ALL THREE is a real "every kind"
 * override (distinct from the Positive default), so it is stored verbatim,
 * never collapsed to absence.
 */
import { describe, it, expect } from 'vitest'
import { parseReferenceDocIntents } from '@server/routes/applications.js'

describe('parseReferenceDocIntents — the per-document validator', () => {
  it('treats null as clear-to-default', () => {
    expect(parseReferenceDocIntents({ proposerIntents: null })).toEqual({ kind: 'clear' })
  })

  it('stores a subset verbatim', () => {
    expect(parseReferenceDocIntents({ proposerIntents: ['happy-path', 'negative'] }))
      .toEqual({ kind: 'value', value: ['happy-path', 'negative'] })
  })

  it('stores all three verbatim — a real "every kind" override, not the default', () => {
    expect(parseReferenceDocIntents({ proposerIntents: ['happy-path', 'negative', 'edge-case'] }))
      .toEqual({ kind: 'value', value: ['happy-path', 'negative', 'edge-case'] })
  })

  it('refuses a body with no proposerIntents field', () => {
    expect(parseReferenceDocIntents({ name: 'x' }).kind).toBe('invalid')
    expect(parseReferenceDocIntents({}).kind).toBe('invalid')
  })

  it('refuses an empty selection', () => {
    const out = parseReferenceDocIntents({ proposerIntents: [] })
    expect(out.kind).toBe('invalid')
    // Plain language: the operator reads this, not a schema message.
    if (out.kind === 'invalid') expect(out.error).toMatch(/at least one/i)
  })

  it('refuses an unrecognized kind and names it', () => {
    const out = parseReferenceDocIntents({ proposerIntents: ['happy-path', 'sideways'] })
    expect(out.kind).toBe('invalid')
    if (out.kind === 'invalid') expect(out.error).toContain('sideways')
  })

  it('de-duplicates repeats', () => {
    expect(parseReferenceDocIntents({ proposerIntents: ['negative', 'negative'] }))
      .toEqual({ kind: 'value', value: ['negative'] })
  })
})
