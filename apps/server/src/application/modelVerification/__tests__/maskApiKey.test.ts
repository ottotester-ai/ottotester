/**
 * maskApiKey — masking rules for the API-key preview shown on the
 * Admin → Models → Assignment page.
 *
 * The security-load-bearing assertions: a short value never reveals any
 * character, the preview never contains the full secret, and the output
 * doesn't encode the key's exact length.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { maskApiKey, resolveApiKeyPreview } from '../maskApiKey.js'

describe('maskApiKey', () => {
  it('returns null for empty / unset values', () => {
    expect(maskApiKey(undefined)).toBeNull()
    expect(maskApiKey(null)).toBeNull()
    expect(maskApiKey('')).toBeNull()
    expect(maskApiKey('   ')).toBeNull()
  })

  it('fully masks a short value (< 8 chars) — no characters revealed', () => {
    const masked = maskApiKey('sk-12')
    expect(masked).toBe('••••••••')
    expect(masked).not.toContain('sk')
    expect(masked).not.toContain('12')
  })

  it('shows only the last 4 for a medium value (8–15 chars)', () => {
    expect(maskApiKey('abcdefghijkl')).toBe('…ijkl') // 12 chars
  })

  it('shows first 4 + last 4 for a real-length key (>= 16 chars)', () => {
    expect(maskApiKey('sk-abcdefghijklmnopZ9k2')).toBe('sk-a…Z9k2')
  })

  it('never includes the full secret and never reveals the middle', () => {
    const secret = 'sk-proj-SUPERSECRETMIDDLE-AB12'
    const masked = maskApiKey(secret)!
    expect(masked).not.toContain('SUPERSECRETMIDDLE')
    expect(secret).not.toContain(masked) // preview is not a substring of the key
  })

  it('does not encode the exact length (fixed ellipsis, fixed bullet count)', () => {
    // Two keys of very different lengths produce same-width head/tail.
    const a = maskApiKey('sk-aXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXZ9k2')!
    const b = maskApiKey('sk-aYYYYYYYYZ9k2')! // 16 chars
    expect(a).toBe('sk-a…Z9k2')
    expect(b).toBe('sk-a…Z9k2')
    // Identical preview despite a being far longer — length not leaked.
    expect(a).toBe(b)
  })

  it('trims surrounding whitespace before masking', () => {
    expect(maskApiKey('  sk-abcdefghijklmnopZ9k2  ')).toBe('sk-a…Z9k2')
  })
})

describe('resolveApiKeyPreview', () => {
  const TOUCHED = ['__MASK_TEST_A', '__MASK_TEST_B']
  afterEach(() => {
    for (const k of TOUCHED) delete process.env[k]
  })

  it('returns null preview + null envVar when no env var in the chain is set', () => {
    expect(resolveApiKeyPreview(['__MASK_TEST_A', '__MASK_TEST_B'])).toEqual({
      preview: null,
      envVar: null,
    })
  })

  it('masks the first set + non-empty env var and reports its name', () => {
    process.env.__MASK_TEST_A = '   ' // set but blank — skipped
    process.env.__MASK_TEST_B = 'sk-abcdefghijklmnopZ9k2'
    expect(resolveApiKeyPreview(TOUCHED)).toEqual({
      preview: 'sk-a…Z9k2',
      envVar: '__MASK_TEST_B',
    })
  })

  it('prefers the earlier env var when both are set and reports THAT name', () => {
    process.env.__MASK_TEST_A = 'aaaaAAAAaaaaWXYZ'
    process.env.__MASK_TEST_B = 'sk-abcdefghijklmnopZ9k2'
    expect(resolveApiKeyPreview(TOUCHED)).toEqual({
      preview: 'aaaa…WXYZ',
      envVar: '__MASK_TEST_A',
    })
  })
})
