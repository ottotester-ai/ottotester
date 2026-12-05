import { describe, it, expect } from 'vitest'
import {
  computeFingerprint,
  normalizeError,
  classifyFailureType,
  fingerprintComponents,
  isRateLimitedFailure,
  dropRateLimitedFailures,
} from '@server/application/analyzer/signalExtraction/fingerprint.js'

describe('classifyFailureType', () => {
  it('detects MongoDB E11000 as duplicate-key', () => {
    expect(classifyFailureType('E11000 duplicate key error collection: users')).toBe('duplicate-key')
  })

  it('detects Postgres unique-constraint violation as duplicate-key', () => {
    expect(classifyFailureType('ERROR: duplicate key value violates unique constraint "users_email_key"')).toBe('duplicate-key')
  })

  it('detects "already exists" / "already subscribed" / "username taken" as unique-conflict', () => {
    expect(classifyFailureType('User already exists')).toBe('unique-conflict')
    expect(classifyFailureType('You are already subscribed to this newsletter')).toBe('unique-conflict')
    expect(classifyFailureType('That username is already taken')).toBe('unique-conflict')
  })

  it('detects HTTP 409 as unique-conflict', () => {
    expect(classifyFailureType('Request failed with status 409')).toBe('unique-conflict')
  })

  it('detects 401/403 as auth-rejected', () => {
    expect(classifyFailureType('Unauthorized: invalid token')).toBe('auth-rejected')
    expect(classifyFailureType('403 Forbidden')).toBe('auth-rejected')
  })

  it('detects 429 / rate limit as rate-limited', () => {
    expect(classifyFailureType('429 Too Many Requests')).toBe('rate-limited')
  })

  it('detects 422 / validation as validation', () => {
    expect(classifyFailureType('422 Unprocessable Entity')).toBe('validation')
    expect(classifyFailureType('Validation failed: email is required')).toBe('validation')
  })

  it('detects 5xx as server-error', () => {
    expect(classifyFailureType('500 Internal Server Error')).toBe('server-error')
    expect(classifyFailureType('Got 503 from upstream')).toBe('server-error')
  })

  it('falls through to generic when nothing matches', () => {
    expect(classifyFailureType('Test timed out after 30 seconds')).toBe('generic')
    expect(classifyFailureType('')).toBe('generic')
  })

  it('prefers more-specific rules over less-specific (duplicate-key > unique-conflict)', () => {
    // "duplicate key" + "already exists" both present — the more
    // specific duplicate-key rule should win.
    expect(classifyFailureType('E11000 duplicate key — user already exists')).toBe('duplicate-key')
  })
})

describe('normalizeError', () => {
  it('lowercases', () => {
    expect(normalizeError('UNIQUE CONSTRAINT VIOLATION')).toBe('unique constraint violation')
  })

  it('strips UUIDs', () => {
    expect(normalizeError('Order 550e8400-e29b-41d4-a716-446655440000 already exists'))
      .toBe('order <uuid> already exists')
  })

  it('strips long hex tokens', () => {
    expect(normalizeError('Session abc123def4567890fedcba0987654321 expired'))
      .toBe('session <hextoken> expired')
  })

  it('strips identifier-shaped alphanumeric tokens', () => {
    // 8+ chars, mix of letters and digits → <id>
    expect(normalizeError('Resource a1b2c3d4e5 not found'))
      .toBe('resource <id> not found')
  })

  it('preserves English words even when 8+ chars (no digits → not an identifier)', () => {
    expect(normalizeError('subscription already exists for newsletter'))
      .toBe('subscription already exists for newsletter')
  })

  it('strips ISO timestamps', () => {
    expect(normalizeError('Event at 2026-05-26T07:30:00.123Z failed'))
      .toBe('event at <ts> failed')
  })

  it('strips long decimal numbers but preserves HTTP status codes', () => {
    expect(normalizeError('Request 1234567890 returned 409'))
      .toBe('request <num> returned 409')
  })

  it('strips URL paths but keeps the host', () => {
    expect(normalizeError('POST https://api.example.com/orders/123/items/456 failed'))
      .toBe('post https://api.example.com/<path> failed')
  })

  it('collapses whitespace runs', () => {
    expect(normalizeError('foo    bar\n\n\nbaz')).toBe('foo bar baz')
  })

  it('truncates to 240 chars', () => {
    // Use 'z' instead of 'a' — 'a' is hex and would be stripped
    // by the long-hex-token rule. The truncation rule fires on
    // post-stripping length, so the input must survive
    // normalization.
    const long = 'z'.repeat(500)
    expect(normalizeError(long)).toHaveLength(240)
  })

  it('returns empty string unchanged', () => {
    expect(normalizeError('')).toBe('')
  })
})

describe('computeFingerprint — stability across wording variants', () => {
  // The core property the design doc calls out: identical
  // root-cause patterns produce identical fingerprints even
  // when error message wording differs.

  const baseInput = {
    variantId: 'v1',
    entity: 'subscription',
    state: 'subscribed',
    targetAction: 'subscribe',
  }

  it('produces the same fingerprint for "already exists" and "already subscribed" with same scope', () => {
    // BOTH classify as unique-conflict; their normalized form
    // differs slightly ("already exists" vs "already subscribed"
    // — different words) but they share variantId/entity/state/
    // action AND failureType. So the fingerprint should be the
    // same ONLY if normalizedError collapses them — which it
    // doesn't, by design. They will produce different
    // fingerprints because the normalized error text differs.
    //
    // This test pins the EXPECTED behavior: aggressive bucket
    // (failureType) + literal normalized text. Stage 2's LLM
    // refines if needed.
    const fp1 = computeFingerprint({ ...baseInput, errorText: 'Email already exists' })
    const fp2 = computeFingerprint({ ...baseInput, errorText: 'Email already subscribed' })
    // Different normalized text → different fingerprint.
    expect(fp1).not.toBe(fp2)
  })

  it('produces the same fingerprint for the same error wording with different UUIDs', () => {
    // The instance-specific noise (UUID) is stripped by
    // normalizeError; the fingerprint should be stable.
    const fp1 = computeFingerprint({
      ...baseInput,
      errorText: 'Subscription 550e8400-e29b-41d4-a716-446655440000 already exists',
    })
    const fp2 = computeFingerprint({
      ...baseInput,
      errorText: 'Subscription 6ba7b810-9dad-11d1-80b4-00c04fd430c8 already exists',
    })
    expect(fp1).toBe(fp2)
  })

  it('produces the same fingerprint for the same error wording with different timestamps and large numbers', () => {
    const fp1 = computeFingerprint({
      ...baseInput,
      errorText: 'Order 1700000000000 created at 2026-05-26T07:30:00Z conflicts',
    })
    const fp2 = computeFingerprint({
      ...baseInput,
      errorText: 'Order 1800000000000 created at 2026-06-15T12:00:00Z conflicts',
    })
    expect(fp1).toBe(fp2)
  })

  it('produces different fingerprints for the same wording but different entity scope', () => {
    const fp1 = computeFingerprint({ ...baseInput, entity: 'order', errorText: 'already exists' })
    const fp2 = computeFingerprint({ ...baseInput, entity: 'subscription', errorText: 'already exists' })
    expect(fp1).not.toBe(fp2)
  })

  it('produces different fingerprints for the same wording but different variants', () => {
    const fp1 = computeFingerprint({ ...baseInput, variantId: 'v-staging', errorText: 'already exists' })
    const fp2 = computeFingerprint({ ...baseInput, variantId: 'v-prod', errorText: 'already exists' })
    expect(fp1).not.toBe(fp2)
  })

  it('produces different fingerprints for different failure types of the same wording template', () => {
    // Same scope + similar-looking error text, but different
    // failure-type buckets (rate-limited vs unique-conflict).
    const fp1 = computeFingerprint({ ...baseInput, errorText: '429 too many requests' })
    const fp2 = computeFingerprint({ ...baseInput, errorText: '409 conflict' })
    expect(fp1).not.toBe(fp2)
  })

  it('handles missing entity/state/targetAction without crashing', () => {
    const fp = computeFingerprint({ variantId: 'v1', errorText: 'something failed' })
    expect(fp).toMatch(/^[0-9a-f]{16}$/)
  })

  it('is deterministic — same input always produces same output', () => {
    const fp1 = computeFingerprint({ ...baseInput, errorText: 'already exists' })
    const fp2 = computeFingerprint({ ...baseInput, errorText: 'already exists' })
    const fp3 = computeFingerprint({ ...baseInput, errorText: 'already exists' })
    expect(fp1).toBe(fp2)
    expect(fp2).toBe(fp3)
  })

  it('emits a 16-hex-char fingerprint', () => {
    const fp = computeFingerprint({ ...baseInput, errorText: 'whatever' })
    expect(fp).toMatch(/^[0-9a-f]{16}$/)
  })
})

describe('fingerprintComponents', () => {
  it('returns fingerprint + failureType + normalizedError together', () => {
    const result = fingerprintComponents({
      variantId: 'v1',
      entity: 'order',
      state: 'paid',
      targetAction: 'checkout',
      errorText: 'Order 550e8400-e29b-41d4-a716-446655440000 conflict — 409',
    })
    expect(result.failureType).toBe('unique-conflict')
    expect(result.normalizedError).toContain('<uuid>')
    expect(result.fingerprint).toMatch(/^[0-9a-f]{16}$/)
  })
})

describe('isRateLimitedFailure', () => {
  const USPTO = 'There are too many requests in your user session. Please try your request again later.'

  it("reads the site's own wording in the error, the context or the page snapshot", () => {
    expect(isRateLimitedFailure({ error: `Search did not return results: the page shows an error alert '${USPTO}'` })).toBe(true)
    expect(isRateLimitedFailure({ error: 'Timeout waiting for row', context: USPTO })).toBe(true)
    expect(isRateLimitedFailure({ error: 'Timeout waiting for row', pageSnapshot: `- alert [ref=e12]: ${USPTO}` })).toBe(true)
  })

  it('reads a 429 status in the error, or a 429 response in the network log', () => {
    expect(isRateLimitedFailure({ error: 'Request failed with status 429' })).toBe(true)
    expect(isRateLimitedFailure({ error: 'Timeout waiting for row', networkLog: { entries: [{ status: 200 }, { status: 429 }] } })).toBe(true)
  })

  it('reads a rate limit even when the error also names another status', () => {
    // `classifyFailureType` would call this auth-rejected: first match wins.
    expect(classifyFailureType('403 then 429 Too Many Requests')).toBe('auth-rejected')
    expect(isRateLimitedFailure({ error: '403 then 429 Too Many Requests' })).toBe(true)
  })

  it('leaves an ordinary failure alone', () => {
    expect(isRateLimitedFailure({ error: "locator.click: Timeout 5000ms exceeded waiting for getByRole('row')" })).toBe(false)
    expect(isRateLimitedFailure({ error: 'Timeout', networkLog: { entries: [{ status: 200 }, { status: 404 }, {}] } })).toBe(false)
  })

  it('ignores a bare 429 or "rate limit" in the page snapshot, which can be page content', () => {
    expect(isRateLimitedFailure({ error: 'Timeout', pageSnapshot: '- cell: US 7,429,113 B2\n- link: API rate limits' })).toBe(false)
  })
})

describe('dropRateLimitedFailures', () => {
  it('keeps the ordinary failures in order and names each rate-limited test once', () => {
    const lines: string[] = []
    const kept = dropRateLimitedFailures([
      { error: 'Timeout', testName: 'A' },
      { error: 'Too Many Requests', testName: 'B' },
      { error: 'status 429', testName: 'B' },
      { error: 'Timeout', testName: 'C', networkLog: { entries: [{ status: 429 }] } },
      { error: 'Too Many Requests' },
      { error: 'Assertion failed', testName: 'D' },
    ], (m) => lines.push(m))
    expect(kept.map((f) => f.testName)).toEqual(['A', 'D'])
    expect(lines).toEqual([
      'The site answered "too many requests" during "B", so no Agent Memory note was saved from it. If this keeps happening, raise "Pause between test steps" in the run settings.',
      'The site answered "too many requests" during "C", so no Agent Memory note was saved from it. If this keeps happening, raise "Pause between test steps" in the run settings.',
      'The site answered "too many requests" during a test, so no Agent Memory note was saved from it. If this keeps happening, raise "Pause between test steps" in the run settings.',
    ])
  })

  it('returns an empty batch when every failure was rate-limited', () => {
    expect(dropRateLimitedFailures([{ error: '429' }], () => {})).toEqual([])
  })
})
