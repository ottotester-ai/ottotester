/**
 * sanitizeBearers — unit tests.
 *
 * Coverage focus: edge cases that make exact-match string
 * redaction subtle, not the happy path. The happy path is
 * "split + join" which is hard to break.
 */
import { describe, expect, it } from 'vitest'
import { maskWholeWords, sanitizeBearers, signInValuesOf } from '@server/infrastructure/crypto/sanitizeBearers.js'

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

  it('gives each sign-in step\'s secrets in one list and its username in the other', () => {
    const { secrets, usernames } = signInValuesOf(credentials)
    expect(secrets.sort()).toEqual(['JBSWY3DP', 'cs-999', 'hunter22', 'tok-abc123'])
    expect(usernames).toEqual(['librarian@example.test', 'reader-7'])
  })
})

describe('maskWholeWords', () => {
  it('masks a username standing as a word, and leaves words that only contain it', () => {
    expect(maskWholeWords('Signed in as admin', ['admin'])).toBe('Signed in as ***')
    expect(maskWholeWords('Signed in as admin.', ['admin'])).toBe('Signed in as ***.')
    expect(maskWholeWords('"admin" opened the administrator page for admins', ['admin'])).toBe('"***" opened the administrator page for admins')
    expect(maskWholeWords('my_admin and admin2 and admin.old', ['admin'])).toBe('my_admin and admin2 and admin.old')
  })

  it('masks an email username whole, and not a part of it', () => {
    expect(maskWholeWords('Signed in as librarian@example.test.', ['librarian@example.test'])).toBe('Signed in as ***.')
    expect(maskWholeWords('Wrote tests/librarian.spec.ts', ['librarian'])).toBe('Wrote tests/librarian.spec.ts')
  })

  it('masks every whole-word use in a line', () => {
    expect(maskWholeWords('test signed in; test signed out; tests ran', ['test'])).toBe('*** signed in; *** signed out; tests ran')
  })

  it('takes any characters, with nothing to escape', () => {
    expect(maskWholeWords('as a+b(c) now', ['a+b(c)'])).toBe('as *** now')
  })
})
