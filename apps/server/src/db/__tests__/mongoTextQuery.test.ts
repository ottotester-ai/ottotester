/**
 * Tests for sanitizeMongoTextQuery.
 *
 * Pins the contract that the Lexical retrievers rely on: every Mongo
 * `$text` operator character gets neutralized, identifier-shaped tokens
 * survive, length bounds apply, total query cost is capped, and the
 * `changed` flag fires when (and only when) sanitization mattered.
 *
 * The reproduction case at the bottom uses the exact Playwright error
 * string from the Orange HRM bug that motivated this fix — the empirical
 * proof that the fix addresses the real-world input, not a stylized one.
 */
import { describe, it, expect } from 'vitest'
import { sanitizeMongoTextQuery } from '@server/db/mongoTextQuery.js'

describe('sanitizeMongoTextQuery — operator-character neutralization', () => {
  it('replaces hyphens with spaces (the previous inline behavior)', () => {
    // `-token` is Mongo $text's NOT operator. `login-btn-form` would
    // otherwise mean `login NOT btn NOT form`.
    expect(sanitizeMongoTextQuery('login-btn-form').cleaned).toBe('login btn form')
  })

  it('strips double quotes (the original root cause)', () => {
    // `"phrase"` is $text's required-phrase delimiter. A raw query with
    // HTML attribute values like `class="x"` would silently demand the
    // exact phrase be present in every result.
    expect(sanitizeMongoTextQuery('class="foo bar"').cleaned).toBe('class foo bar')
  })

  it('strips backslashes', () => {
    // `\` is $text's escape character; passing it through can trigger
    // obscure parse paths depending on what follows.
    expect(sanitizeMongoTextQuery('path\\to\\file').cleaned).toBe('path to file')
  })

  it('strips parens, colons, semicolons, equals, and other punctuation', () => {
    expect(sanitizeMongoTextQuery('expect(locator):toBeVisible();').cleaned)
      .toBe('expect locator toBeVisible')
  })
})

describe('sanitizeMongoTextQuery — HTML stripping', () => {
  it('removes HTML tags before tokenizing', () => {
    expect(sanitizeMongoTextQuery('<span class="x">hello</span> world').cleaned)
      .toBe('hello world')
  })

  it('strips attribute hashes that live only in the DOM scaffold', () => {
    // Vue's per-component scoping hash (`data-v-<hash>`) is pure noise
    // for retrieval — the corresponding hint corpus has no such tokens.
    expect(sanitizeMongoTextQuery('<div data-v-7b563373="" class="oxd-text">No Records Found</div>').cleaned)
      .toBe('No Records Found')
  })
})

describe('sanitizeMongoTextQuery — token length bounds', () => {
  it('drops tokens shorter than 2 characters', () => {
    // Mongo's English text analyzer doesn't reliably strip single-char
    // tokens; explicit floor avoids relying on tokenizer internals.
    expect(sanitizeMongoTextQuery('a I to be or not').cleaned).toBe('to be or not')
  })

  it('drops tokens longer than 40 characters', () => {
    // A single 50-char run with no whitelisted-character break is
    // dropped wholesale; surrounding shorter tokens survive. Base64
    // chunks, content hashes, and any opaque unbroken identifier this
    // long contribute zero retrieval signal — never match any indexed
    // hint field — and inflate query cost.
    const longRun = 'x'.repeat(50)
    expect(sanitizeMongoTextQuery(`prefix ${longRun} suffix`).cleaned)
      .toBe('prefix suffix')

    // A hyphenated UUID is split by the sanitizer (hyphens → spaces)
    // into shorter pieces, all of which survive — the length cap fires
    // per-token, not on the input as a whole. Worth pinning so a
    // future "drop tokens >36 chars to catch UUIDs" tightening makes a
    // deliberate decision rather than slipping through silently.
    const uuid = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890aaaa'
    const out = sanitizeMongoTextQuery(`prefix ${uuid} suffix`).cleaned
    expect(out).toContain('a1b2c3d4')
    expect(out).toContain('ef1234567890aaaa')
  })
})

describe('sanitizeMongoTextQuery — total token cap', () => {
  it('caps output at 100 tokens', () => {
    const longInput = Array.from({ length: 200 }, (_, i) => `tok${i}`).join(' ')
    const out = sanitizeMongoTextQuery(longInput).cleaned
    expect(out.split(/\s+/).length).toBe(100)
  })
})

describe('sanitizeMongoTextQuery — empty cases', () => {
  it('returns empty string when input is whitespace-only', () => {
    const out = sanitizeMongoTextQuery('   ')
    expect(out.cleaned).toBe('')
  })

  it('returns empty string when input is operator-chars-only', () => {
    // After stripping, nothing remains.
    const out = sanitizeMongoTextQuery('---""\\')
    expect(out.cleaned).toBe('')
  })

  it('returns empty string when input is HTML-tags-only', () => {
    const out = sanitizeMongoTextQuery('<span><div></div></span>')
    expect(out.cleaned).toBe('')
  })
})

describe('sanitizeMongoTextQuery — changed flag', () => {
  it('reports changed=false when input was already clean', () => {
    // Whitespace-trimmed, all whitelisted chars, all token lengths fine.
    const out = sanitizeMongoTextQuery('login button submit')
    expect(out.changed).toBe(false)
  })

  it('reports changed=true when any operator char was stripped', () => {
    const out = sanitizeMongoTextQuery('login "button"')
    expect(out.changed).toBe(true)
  })

  it('reports changed=true when HTML was stripped', () => {
    const out = sanitizeMongoTextQuery('<span>hello</span>')
    expect(out.changed).toBe(true)
  })

  it('reports changed=true when a long token was dropped', () => {
    const out = sanitizeMongoTextQuery(`hi ${'x'.repeat(50)} world`)
    expect(out.changed).toBe(true)
  })
})

describe('sanitizeMongoTextQuery — bug reproduction', () => {
  it('produces a non-empty query from the exact Playwright error that originally returned zero hits', () => {
    // The verbatim error string from the Orange HRM bug. Pre-fix, the
    // unsanitized double quotes around `class="oxd-text oxd-text--span"`
    // and `data-v-7b563373=""` made Mongo demand those phrases be
    // present in every result, dropping all 46 matching hints. Post-fix
    // the cleaned query is pure operator-free tokens that surface the
    // right hint at top BM25 score (verified empirically against the
    // live Mongo at the time the bug was filed).
    const raw = `Error: expect(locator).toBeVisible() failed Locator: getByText('No Records Found') Expected: visible Error: strict mode violation: getByText('No Records Found') resolved to 2 elements: 1) <span data-v-7b563373="" data-v-5a621acd="" class="oxd-text oxd-text--span">No Records Found</span> aka locator('span').filter({ hasText: 'No Records Found' }) Failed selector: getByText('No Records Found')`
    const out = sanitizeMongoTextQuery(raw)
    expect(out.changed).toBe(true)
    // Signal tokens survive.
    expect(out.cleaned).toContain('getByText')
    expect(out.cleaned).toContain('No Records Found')
    expect(out.cleaned).toContain('strict mode violation')
    expect(out.cleaned).toContain('hasText')
    // Operator characters all gone.
    expect(out.cleaned).not.toMatch(/["()<>{}'\\:.,]/)
    // No HTML tag bracketing or attribute hashes survive.
    expect(out.cleaned).not.toContain('7b563373')
    expect(out.cleaned).not.toContain('span data')
  })
})
