/**
 * stateId primitive tests.
 *
 * The grep gate (`scripts/check-stateid-discipline.mjs`) enforces
 * that this module is the only string-splitter for stateIds. These
 * tests pin the contract the rest of the codebase relies on:
 *
 *   - Format validation accepts the documented `entity:state` shape
 *     and only that shape.
 *   - parseStateId is the inverse of formatStateId; round-trips
 *     stable.
 *   - Invalid inputs fail loudly with a diagnostic message that
 *     names the offending value (operators reading server logs
 *     need to see what they fed in).
 *
 * Future-maintainer note: when the migration to denormalized
 * `entity` + `state` fields lands (see the module docstring on
 * `stateId.ts`), these tests pin the call signature so the
 * one-file change actually stays one file.
 */
import { describe, it, expect } from 'vitest'
import {
  isValidStateId,
  parseStateId,
  formatStateId,
  stateIdInWords,
  STATE_ID_REGEX,
} from '@server/domain/testCases/stateId.js'

describe('isValidStateId', () => {
  it.each([
    ['newsletter:subscribed'],
    ['cart:has-items'],
    ['order:paid'],
    ['order:in-flight'],
    ['account:exists'],
    ['a:b'],
    ['a1:b2'],
    ['user-account:awaiting-verification'],
  ])('accepts %s', (input) => {
    expect(isValidStateId(input)).toBe(true)
  })

  it.each([
    // wrong separator
    ['newsletter.subscribed'],
    ['newsletter_subscribed'],
    ['newsletter-subscribed'],
    // multiple colons
    ['order:status:paid'],
    // empty sides
    [':subscribed'],
    ['newsletter:'],
    [':'],
    // uppercase
    ['Newsletter:subscribed'],
    ['newsletter:Subscribed'],
    // leading non-letter
    ['1newsletter:subscribed'],
    ['-newsletter:subscribed'],
    // disallowed characters
    ['news letter:subscribed'],
    ['newsletter:sub_scribed'],
    ['newsletter:sub.scribed'],
    // empty / whitespace
    [''],
    [' '],
    ['  newsletter:subscribed  '],
  ])('rejects %s', (input) => {
    expect(isValidStateId(input)).toBe(false)
  })

  it.each([
    [null],
    [undefined],
    [42],
    [{}],
    [['newsletter:subscribed']],
    [true],
  ])('rejects non-string %s as type-guard', (input) => {
    expect(isValidStateId(input)).toBe(false)
  })

  it('narrows the type to string for valid input (type-guard contract)', () => {
    const v: unknown = 'order:paid'
    if (isValidStateId(v)) {
      // If the type guard fires, TS knows v: string. The .split here
      // is permitted only because we're in a unit test of the parser
      // itself; production code must use parseStateId.
      // eslint-disable-next-line no-restricted-syntax
      expect(v.toUpperCase()).toBe('ORDER:PAID')
    } else {
      throw new Error('isValidStateId rejected a valid stateId')
    }
  })
})

describe('parseStateId', () => {
  it('splits a valid stateId into entity + state', () => {
    expect(parseStateId('newsletter:subscribed')).toEqual({
      entity: 'newsletter',
      state: 'subscribed',
    })
  })

  it('preserves hyphens on both sides', () => {
    expect(parseStateId('user-account:awaiting-verification')).toEqual({
      entity: 'user-account',
      state: 'awaiting-verification',
    })
  })

  it('throws on invalid stateId with a diagnostic that names the input', () => {
    // The error message is JSON-stringified for safety (so weird
    // characters don't break the diagnostic), so the regex matches
    // the quoted form. The shape hint mentions '<entity>:<state>'
    // verbatim.
    expect(() => parseStateId('Newsletter:Subscribed')).toThrowError(
      /Invalid stateId: "Newsletter:Subscribed".*<entity>:<state>/,
    )
  })

  it('throws on empty string', () => {
    expect(() => parseStateId('')).toThrowError(/Invalid stateId/)
  })

  it('throws on whitespace-padded input (does not trim — strict shape)', () => {
    expect(() => parseStateId('  newsletter:subscribed  ')).toThrowError(/Invalid stateId/)
  })
})

describe('formatStateId', () => {
  it('composes a valid stateId from parts', () => {
    expect(formatStateId({ entity: 'cart', state: 'has-items' })).toBe('cart:has-items')
  })

  it('round-trips parseStateId', () => {
    const original = 'order:in-flight'
    const parsed = parseStateId(original)
    expect(formatStateId(parsed)).toBe(original)
  })

  it('throws when composed parts would produce an invalid stateId', () => {
    expect(() => formatStateId({ entity: 'Newsletter', state: 'subscribed' })).toThrowError(
      /Invalid stateId parts/,
    )
  })

  it('catches a hidden colon in entity that would produce a multi-colon stateId', () => {
    // Defensive: if a caller passes `{ entity: 'a:b', state: 'c' }`,
    // the naive composition would produce 'a:b:c' which violates
    // the shape. formatStateId validates the result.
    expect(() => formatStateId({ entity: 'a:b', state: 'c' })).toThrowError(/Invalid stateId parts/)
  })
})

describe('STATE_ID_REGEX (exported for UI hint parity)', () => {
  it('matches the same set of strings as isValidStateId', () => {
    const samples = [
      'newsletter:subscribed',
      'Newsletter:subscribed',
      '',
      'order:status:paid',
    ]
    for (const s of samples) {
      expect(STATE_ID_REGEX.test(s)).toBe(isValidStateId(s))
    }
  })
})

describe('stateIdInWords', () => {
  it.each([
    ['employee:active', 'an active employee'],
    ['employee:exists', 'an employee'],
    ['leave-request:pending', 'a pending leave request'],
    ['order:paid', 'a paid order'],
    ['user:exists', 'a user'],
    ['unit:exists', 'a unit'],
    ['file:uploaded', 'an uploaded file'],
    ['leave-type:exists', 'a leave type'],
    ['european-office:exists', 'a european office'],
    ['hour:booked', 'a booked hour'],
    ['hour:exists', 'an hour'],
    ['one-time-code:sent', 'a sent one time code'],
    ['one-time-code:exists', 'a one time code'],
    ['patient:uninsured', 'an uninsured patient'],
    ['user:unidentified', 'an unidentified user'],
    ['url:exists', 'a url'],
    ['usb-drive:exists', 'a usb drive'],
    ['order:unpaid', 'an unpaid order'],
  ])('says %s as "%s"', (label, words) => {
    expect(stateIdInWords(label)).toBe(words)
  })

  it('gives nothing for a malformed label instead of throwing', () => {
    for (const bad of ['employee', 'Employee:Active', 'employee:active:now', '']) {
      expect(stateIdInWords(bad)).toBeUndefined()
    }
  })
})
