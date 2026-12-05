/**
 * Healer fast-path classifier tests.
 *
 * The fast-path is high-precision-low-recall: it fires ONLY when
 * both signals are unambiguous AND the test isn't an intentional
 * negative-path verifier. These tests pin:
 *
 *   - Both signals must fire (AND, not OR).
 *   - Negative-intent test bypasses the fast-path regardless of
 *     signal strength.
 *   - Status-code signal is bounded (no false positives from
 *     adjacent digits).
 *   - Duplicate-pattern signal covers the canonical phrasings
 *     across HTTP layers + database driver layers.
 *   - The diagnosis surfaces BOTH matched signals so an operator
 *     can audit the classification.
 *
 * Future-maintainer note: when richer signal extraction lands
 * (e.g. parsing the network response detail separately from the
 * Playwright error text), keep the AND contract — adding signals
 * should narrow the gate further, never widen it.
 */
import { describe, it, expect } from 'vitest'
import {
  classifyPreconditionConsumed,
  type PreconditionConsumedFailureInput,
} from '@server/application/agents/preconditionConsumedFastPath.js'

function input(over: Partial<PreconditionConsumedFailureInput> = {}): PreconditionConsumedFailureInput {
  return { error: '', ...over }
}

describe('classifyPreconditionConsumed — AND contract', () => {
  it('fires when both Signal A (409) AND Signal B (already exists) appear', () => {
    const result = classifyPreconditionConsumed(
      input({
        error: 'apiResponse status 409 Conflict: { "message": "User already exists" }',
      }),
    )
    expect(result.classification).toBe('precondition-consumed')
    if (result.classification === 'precondition-consumed') {
      expect(result.signalAMatch).toMatch(/409/)
      expect(result.signalBMatch).toMatch(/already exists/)
    }
  })

  it('fires on Postgres-style unique-constraint violation (E-class signal)', () => {
    const result = classifyPreconditionConsumed(
      input({
        error: 'Failed: POST /users 422 — duplicate key value violates unique constraint "users_email_unique"',
      }),
    )
    expect(result.classification).toBe('precondition-consumed')
  })

  it('fires on MongoDB E11000 + 409', () => {
    const result = classifyPreconditionConsumed(
      input({
        error: 'Failed step: HTTP 409 returned. Server log: E11000 duplicate key error collection: app.users index: email_1',
      }),
    )
    expect(result.classification).toBe('precondition-consumed')
  })

  it('falls through when only Signal A (status) is present', () => {
    const result = classifyPreconditionConsumed(
      input({
        error: 'Network error: HTTP 409 Conflict (no further detail)',
      }),
    )
    expect(result.classification).toBe('fall-through')
    if (result.classification === 'fall-through') {
      expect(result.reason).toMatch(/Signal B/)
    }
  })

  it('falls through when only Signal B (duplicate text) is present', () => {
    const result = classifyPreconditionConsumed(
      input({
        error: 'Assertion failed: expected text "already exists" not to be visible',
      }),
    )
    expect(result.classification).toBe('fall-through')
    if (result.classification === 'fall-through') {
      expect(result.reason).toMatch(/Signal A/)
    }
  })
})

describe('classifyPreconditionConsumed — negative-intent exemption', () => {
  it('falls through when intent=negative, even with both signals firing', () => {
    const result = classifyPreconditionConsumed(
      input({
        error: 'apiResponse status 409 Conflict: { "message": "User already exists" }',
        intent: 'negative',
      }),
    )
    expect(result.classification).toBe('fall-through')
    if (result.classification === 'fall-through') {
      expect(result.reason).toMatch(/negative/)
    }
  })

  it('fires normally when intent=happy-path with both signals', () => {
    const result = classifyPreconditionConsumed(
      input({
        error: 'apiResponse status 409 Conflict: { "message": "User already exists" }',
        intent: 'happy-path',
      }),
    )
    expect(result.classification).toBe('precondition-consumed')
  })

  it('fires normally when intent is undefined (unknown intent defaults to permissive)', () => {
    const result = classifyPreconditionConsumed(
      input({
        error: 'apiResponse status 409 Conflict: { "message": "User already exists" }',
      }),
    )
    expect(result.classification).toBe('precondition-consumed')
  })

  it('fires when intent=edge-case (only negative is exempt)', () => {
    const result = classifyPreconditionConsumed(
      input({
        error: 'apiResponse status 409 Conflict: { "message": "User already exists" }',
        intent: 'edge-case',
      }),
    )
    expect(result.classification).toBe('precondition-consumed')
  })
})

describe('classifyPreconditionConsumed — status pattern coverage', () => {
  it('matches HTTP 409 with word boundaries', () => {
    const result = classifyPreconditionConsumed(
      input({ error: 'Status 409: duplicate key' }),
    )
    expect(result.classification).toBe('precondition-consumed')
  })

  it('does NOT match a digit string containing 409 with surrounding digits', () => {
    const result = classifyPreconditionConsumed(
      input({ error: 'Network timeout at port 14098, response: name already taken' }),
    )
    expect(result.classification).toBe('fall-through')
  })

  it('matches HTTP 422 phrasing', () => {
    const result = classifyPreconditionConsumed(
      input({ error: 'Got 422 Unprocessable Entity: email is already taken' }),
    )
    expect(result.classification).toBe('precondition-consumed')
  })

  it('matches "Conflict" as a prose alias for 409', () => {
    const result = classifyPreconditionConsumed(
      input({ error: 'Response: Conflict — record with that key already exists' }),
    )
    expect(result.classification).toBe('precondition-consumed')
  })

  it('matches "Unprocessable Entity" as a prose alias for 422', () => {
    const result = classifyPreconditionConsumed(
      input({ error: 'Unprocessable Entity: this email is already registered' }),
    )
    expect(result.classification).toBe('precondition-consumed')
  })

  it('matches 400 status when paired with duplicate hint', () => {
    const result = classifyPreconditionConsumed(
      input({ error: 'POST /users 400: duplicate key violation' }),
    )
    expect(result.classification).toBe('precondition-consumed')
  })
})

describe('classifyPreconditionConsumed — duplicate-pattern coverage', () => {
  it.each([
    ['User already exists in the system', '409'],
    ['Email already subscribed to newsletter', '409'],
    ['Account already registered with this address', '409'],
    ['Username already in use', '409'],
    ['username taken', '409'],
    ['handle is already taken', '409'],
    ['email taken', '409'],
    ['duplicate key in table users', '409'],
    ['duplicate entry for email column', '409'],
    ['unique constraint failed', '409'],
    ['violates unique constraint "users_email_unique"', '409'],
    ['cannot be reused', '409'],
    ['one-time code already used', '409'],
    ['one time use token consumed', '409'],
  ])('matches "%s" with %s status', (text, status) => {
    const result = classifyPreconditionConsumed(
      input({ error: `${status}: ${text}` }),
    )
    expect(result.classification).toBe('precondition-consumed')
  })

  it('does NOT match "taken from a different source" (false-positive guard for the "taken" pattern)', () => {
    const result = classifyPreconditionConsumed(
      input({ error: '409 returned. Detail: data was taken from cache and is stale' }),
    )
    expect(result.classification).toBe('fall-through')
  })
})

describe('classifyPreconditionConsumed — diagnosis surfaces both signals', () => {
  it('includes both matched signals in the diagnosis message', () => {
    const result = classifyPreconditionConsumed(
      input({
        error: 'apiResponse status 409 Conflict: { "message": "User already exists" }',
      }),
    )
    expect(result.classification).toBe('precondition-consumed')
    if (result.classification === 'precondition-consumed') {
      expect(result.diagnosis).toMatch(/Signal A/)
      expect(result.diagnosis).toMatch(/Signal B/)
      expect(result.diagnosis).toMatch(/409/)
      expect(result.diagnosis).toMatch(/already exists/)
    }
  })

  it('includes operator-actionable remediation guidance', () => {
    const result = classifyPreconditionConsumed(
      input({
        error: 'apiResponse status 409 Conflict: { "message": "User already exists" }',
      }),
    )
    if (result.classification === 'precondition-consumed') {
      expect(result.diagnosis).toMatch(/state fixture/)
      expect(result.diagnosis).toMatch(/wasConsumed/)
    }
  })
})

describe('classifyPreconditionConsumed — edge cases', () => {
  it('falls through on empty error string', () => {
    const result = classifyPreconditionConsumed(input({ error: '' }))
    expect(result.classification).toBe('fall-through')
    if (result.classification === 'fall-through') {
      expect(result.reason).toMatch(/no error text/i)
    }
  })

  it('falls through on a non-string error (defensive against type drift)', () => {
    const result = classifyPreconditionConsumed(
      input({ error: null as unknown as string }),
    )
    expect(result.classification).toBe('fall-through')
  })

  it('is case-insensitive across signals', () => {
    const result = classifyPreconditionConsumed(
      input({ error: 'CONFLICT: USERNAME ALREADY TAKEN' }),
    )
    expect(result.classification).toBe('precondition-consumed')
  })
})
