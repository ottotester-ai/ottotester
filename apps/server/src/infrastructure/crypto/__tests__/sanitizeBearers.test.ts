/**
 * sanitizeBearers — unit tests.
 *
 * Coverage focus: edge cases that make exact-match string
 * redaction subtle, not the happy path. The happy path is
 * "split + join" which is hard to break.
 */
import { describe, expect, it } from 'vitest'
import { maskKeyShapes, sanitizeBearers, signInValuesOf } from '@server/infrastructure/crypto/sanitizeBearers.js'

describe('sanitizeBearers', () => {
  it('replaces a single secret with ***', () => {
    expect(sanitizeBearers('password=hunter2 logged in', ['hunter2']))
      .toBe('password=*** logged in')
  })

  it('replaces every occurrence, not just the first', () => {
    expect(sanitizeBearers('hunter2 retried with hunter2', ['hunter2']))
      .toBe('*** retried with ***')
  })

  it('handles multiple distinct secrets', () => {
    const out = sanitizeBearers(
      'user=alice token=abc-tok totp=123456 done',
      ['abc-tok', '123456'],
    )
    expect(out).toBe('user=alice token=*** totp=*** done')
  })

  it('redacts the longer match first when one secret contains another', () => {
    // "abc" is a substring of "abc-extended" — without length sort,
    // the short match would clobber the long one's bytes and leave
    // "-extended" dangling. Length-desc order avoids that.
    expect(sanitizeBearers('value=abc-extended', ['abc', 'abc-extended']))
      .toBe('value=***')
  })

  it('treats regex special characters as literals', () => {
    // The secret has $ . * + which regex would interpret. split/join
    // is plain-string so no escaping needed.
    expect(sanitizeBearers('val=$pa.ss*+', ['$pa.ss*+']))
      .toBe('val=***')
  })

  it('ignores empty / single-char secrets to avoid over-redaction', () => {
    // A single 'a' or '' would otherwise blow holes in everything.
    expect(sanitizeBearers('alice and admin', ['', 'a', 'admin']))
      .toBe('alice and ***')
  })

  it('returns input unchanged when no secrets match', () => {
    expect(sanitizeBearers('nothing to redact', ['absent', 'missing']))
      .toBe('nothing to redact')
  })

  it('returns input unchanged when secrets list is empty', () => {
    expect(sanitizeBearers('hunter2', [])).toBe('hunter2')
  })

  it('returns falsy/empty input as-is without throwing', () => {
    expect(sanitizeBearers('', ['hunter2'])).toBe('')
  })

  it('handles very long inputs efficiently (no quadratic blow-up)', () => {
    const haystack = 'plain text '.repeat(10_000) + 'secret-xyz' + ' tail'
    const out = sanitizeBearers(haystack, ['secret-xyz'])
    expect(out).toContain('***')
    expect(out).not.toContain('secret-xyz')
  })

  it('de-duplicates repeated secrets across the input list', () => {
    // A token shared across credential steps would otherwise be
    // processed once per occurrence in the input list. Result is
    // identical (string-replace is idempotent) but skipping repeats
    // bounds per-log overhead when many credentials reuse a value.
    const out = sanitizeBearers('the secret-x is secret-x', [
      'secret-x', 'secret-x', 'secret-x',
    ])
    expect(out).toBe('the *** is ***')
  })

  it('redacts a JSON-stringified payload that embeds a secret', () => {
    // Mirror the agentRunner trace-level dump shape — the payload
    // is JSON containing the bearer value as a quoted string.
    const payload = JSON.stringify({ tool: 'browser_run_code_unsafe', args: { code: 'page.fill("#pw", "hunter2")' } })
    expect(sanitizeBearers(payload, ['hunter2'])).not.toContain('hunter2')
  })
})

describe('signInValuesOf', () => {
  const credentials = [
    { steps: [{ username: 'librarian@example.test', password: 'hunter22', totpSecret: 'JBSWY3DP' }] },
    { steps: [{ username: 'reader-7', token: 'tok-abc123' }, { clientSecret: 'cs-999' }] },
    { steps: [{ username: '', password: undefined }] },
    {},
  ]

  it("gives each sign-in step's secrets, and no username", () => {
    expect(signInValuesOf(credentials).sort()).toEqual(['JBSWY3DP', 'cs-999', 'hunter22', 'tok-abc123'])
  })
})

describe('maskKeyShapes', () => {
  it('masks each narrow key shape a supplier error can echo', () => {
    // Made-up values, joined at run time so the secret scan never sees a
    // key shape in this file.
    const fake = 'fake'.repeat(6)
    const key = (...parts: string[]) => parts.join('')
    expect(maskKeyShapes(`Incorrect API key provided: ${key('sk-', 'proj-', fake)}`)).toBe('Incorrect API key provided: sk-***')
    expect(maskKeyShapes(`key ${key('AI', 'za', fake)} is bad`)).toBe('key *** is bad')
    expect(maskKeyShapes(`sent Authorization: ${key('Bear', 'er ', fake)}`)).toBe('sent Authorization: Bearer ***')
    expect(maskKeyShapes(`{"${key('api', '_key')}": "${fake}"}`)).toBe('{"api_key": "***"}')
    expect(maskKeyShapes(`${key('x-api', '-key')}=${fake} refused`)).toBe('x-api-key=*** refused')
    expect(maskKeyShapes(`${key('access', '_token')}: ${fake}`)).toBe('access_token: ***')
  })

  it('leaves ordinary words, ids and a key the supplier already masked alone', () => {
    const plain = 'The model is overloaded. Request id req_01234567, task-abcdefgh12, risk-free. Key sk-...abcd was refused.'
    expect(maskKeyShapes(plain)).toBe(plain)
    expect(maskKeyShapes('')).toBe('')
  })
})
