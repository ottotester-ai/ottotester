/**
 * Finding a test's links and one-time code in an email, and hiding the
 * code in the subject the report shows.
 */
import { describe, expect, it } from 'vitest'
import { findCode, findLinks, hideCode, HIDDEN_CODE } from '../emailContent.js'

describe('findLinks', () => {
  it('takes every link in the HTML in order, then the ones written in the text, each once', () => {
    const html = '<p><a href="https://app.acme.test/reset?token=abc&amp;u=7">Reset</a> or <a href=\'https://app.acme.test/help\'>help</a></p>'
    const text = 'Reset: https://app.acme.test/reset?token=abc&u=7. Questions? https://acme.test/contact.'
    expect(findLinks(text, html)).toEqual([
      'https://app.acme.test/reset?token=abc&u=7',
      'https://app.acme.test/help',
      'https://acme.test/contact',
    ])
  })

  it('keeps only web links', () => {
    const html = '<a href="mailto:help@acme.test">mail</a><a href="javascript:alert(1)">x</a><a href="#top">top</a><a href="http://acme.test/a">a</a>'
    expect(findLinks('', html)).toEqual(['http://acme.test/a'])
  })

  it('reads links from plain text when there is no HTML', () => {
    expect(findLinks('Confirm (https://acme.test/confirm/9f2c) within an hour.', null)).toEqual(['https://acme.test/confirm/9f2c'])
  })

  it('decodes numeric entities in an href', () => {
    expect(findLinks('', '<a href="https://acme.test/a&#x3F;b&#61;1">x</a>')).toEqual(['https://acme.test/a?b=1'])
  })
})

describe('findCode', () => {
  it('prefers a code the sender marked in the OTP-Token header', () => {
    expect(findCode('Your code is 111111', 'Use 222222', '987654')).toBe('987654')
  })

  it('takes the code after a code word, in the subject first', () => {
    expect(findCode('Your verification code is 482913', 'Enter 555555 to continue', null)).toBe('482913')
  })

  it('takes the code before a code word', () => {
    expect(findCode('482913 is your Acme code', '', null)).toBe('482913')
  })

  it('reads a code in the text when the subject has none', () => {
    expect(findCode('Sign in to Acme', 'Your one-time passcode: A7K2Q9. It expires in 10 minutes.', null)).toBe('A7K2Q9')
  })

  it('joins a code written in two groups', () => {
    expect(findCode('', 'Your PIN: 123 456', null)).toBe('123456')
  })

  it('never takes a number with no code word nearby', () => {
    expect(findCode('Order 448812 confirmed', 'Thanks for order 448812. Total $41.20.', null)).toBeNull()
  })

  it('never takes a token from inside a link', () => {
    expect(findCode('Verify your email', 'Verify here: https://acme.test/v?t=AB12CD34 today', null)).toBeNull()
  })
})

describe('hideCode', () => {
  it('replaces every way the code is written', () => {
    expect(hideCode('123 456 is your code (123456, or 123-456)', '123456')).toBe(`${HIDDEN_CODE} is your code (${HIDDEN_CODE}, or ${HIDDEN_CODE})`)
  })

  it('hides a code marked in the header however the subject spaces it', () => {
    const code = findCode('Your code is 123 456', '', '123456')
    expect(hideCode('Your code is 123 456', code!)).toBe(`Your code is ${HIDDEN_CODE}`)
  })

  it('matches in any letter case', () => {
    expect(hideCode('Sign-in code a7k2q9', 'A7K2Q9')).toBe(`Sign-in code ${HIDDEN_CODE}`)
  })

  it('leaves the code inside a longer number alone, and a subject without it', () => {
    expect(hideCode('Order 91234567 confirmed', '123456')).toBe('Order 91234567 confirmed')
    expect(hideCode('Reset your password', '482913')).toBe('Reset your password')
  })

  it('treats characters with a meaning in patterns as plain text', () => {
    expect(hideCode('Your code: a.b*c', 'a.b*c')).toBe(`Your code: ${HIDDEN_CODE}`)
    expect(hideCode('Your code: axbyc', 'a.b*c')).toBe('Your code: axbyc')
  })
})
