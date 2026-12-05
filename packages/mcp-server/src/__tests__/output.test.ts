import { describe, it, expect } from 'vitest'
import { capped, cleanText, cut, MAX_TEXT } from '../output.js'

const TOKEN = 'otto_pat_callerToken1234567890'

describe('cleanText', () => {
  it.each([
    ['a password pair', 'login failed with password=hunter2 for alice', 'hunter2'],
    ['a quoted JSON token', 'body was {"token": "s3cr3t-value-123"}', 's3cr3t-value-123'],
    ['an api key pair', 'retrying with api_key: AKIA1234567890', 'AKIA1234567890'],
    ['a Bearer value', 'sent Authorization: Bearer eyJhbGciOi.payload.sig', 'eyJhbGciOi.payload.sig'],
    ['an OttoTester token', 'token otto_pat_abcdefghijklmnop was used', 'otto_pat_abcdefghijklmnop'],
    ['an operator token', 'minted otto_op_QwErTyUiOpAsDfGh for the CLI', 'otto_op_QwErTyUiOpAsDfGh'],
    ['a query value in an address', 'GET https://api.example.com/v1/items?api_key=K-998877&page=2 failed', 'K-998877'],
    ['a harmless query value too', 'opened https://shop.example.com/cart?coupon=SPRING24', 'SPRING24'],
    ['a password in an address', 'connecting to https://bob:pa55word@db.example.com/x', 'pa55word'],
    ['the caller\'s own token', `echo ${TOKEN} back`, TOKEN],
  ])('masks %s', (_label, text, secret) => {
    const cleaned = cleanText(text, [TOKEN])
    expect(cleaned).not.toContain(secret)
    expect(cleaned).toContain('[redacted]')
  })

  it('masks a quoted secret whose closing quote the API cut off', () => {
    // The failure summary keeps the first 200 characters and adds
    // "... [truncated]", so a long quoted value arrives unclosed.
    const original = `Login rejected: password="hunter2-${'z'.repeat(300)}" was refused`
    const asTheApiSendsIt = `${original.slice(0, 200)}... [truncated]`
    const cleaned = cleanText(asTheApiSendsIt)
    expect(cleaned).not.toContain('hunter2')
    expect(cleaned).toBe('Login rejected: password=[redacted]')
  })

  it('masks an unclosed single-quoted secret too', () => {
    expect(cleanText("token: 'abc123secretvalue and more")).toBe('token: [redacted]')
  })

  it('keeps the readable parts of an address', () => {
    const cleaned = cleanText('GET https://api.example.com/v1/items?api_key=K-1&page=2 failed')
    expect(cleaned).toContain('https://api.example.com/v1/items?api_key=[redacted]&page=[redacted]')
    expect(cleaned.endsWith(' failed')).toBe(true)
  })

  it('leaves ordinary text alone', () => {
    const text = 'Expected the heading "Your cart" to be visible, but it was hidden.'
    expect(cleanText(text)).toBe(text)
  })

  it.each([MAX_TEXT + 1, MAX_TEXT + 50, 10_000, 1_000_000])(
    'cuts %i characters to at most the limit, notice included, and says how much was cut',
    length => {
      const cleaned = cleanText('x'.repeat(length))
      expect(cleaned.length).toBeLessThanOrEqual(MAX_TEXT)
      const kept = cleaned.indexOf('…')
      expect(cleaned).toContain(`[cut, ${length - kept} more characters]`)
    },
  )

  it('turns a missing value into empty text', () => {
    expect(cleanText(undefined)).toBe('')
    expect(cleanText(null)).toBe('')
  })
})

describe('cut', () => {
  it('leaves text at the limit as it is', () => {
    expect(cut('abc', 3)).toBe('abc')
  })

  it('stays within a limit too small for the notice', () => {
    expect(cut('abcdefghij', 5)).toBe('abcde')
  })
})

describe('capped', () => {
  it('keeps the first ones and says how many were left out', () => {
    expect(capped([1, 2, 3, 4, 5], 3)).toEqual({ shown: [1, 2, 3], notShown: 2 })
  })

  it('says nothing was left out when the list fits', () => {
    expect(capped([1, 2], 3)).toEqual({ shown: [1, 2], notShown: undefined })
  })
})

describe('terminal color codes', () => {
  it('are taken out, leaving the words', () => {
    expect(cleanText('\u001b[2mexpect(\u001b[22m\u001b[31mlocator\u001b[39m).toContainText failed')).toBe(
      'expect(locator).toContainText failed',
    )
  })
})
