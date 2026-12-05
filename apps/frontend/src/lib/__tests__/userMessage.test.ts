/**
 * toUserMessage — pins the heuristic for "raw exception text" vs "already-
 * plain backend response". The split is conservative on purpose:
 * we'd rather fall back to a friendly message than leak developer slop.
 */
import { describe, it, expect } from 'vitest'
import { toUserMessage, looksLikeRawException, extractRawDetails } from '../userMessage'

const FB = "Couldn't do the thing. Try again."

describe('looksLikeRawException', () => {
  it.each([
    'TypeError: Cannot read properties of undefined',
    'ReferenceError: foo is not defined',
    'SyntaxError: Unexpected token',
    'RangeError: Maximum call stack size exceeded',
    "ENOENT: no such file or directory, open '/tmp/abc'",
    'EACCES: permission denied',
    'ECONNREFUSED 127.0.0.1:5432',
    'ETIMEDOUT',
    'Failed to fetch',
    'failed to fetch',
    'NetworkError when attempting to fetch resource.',
    'Load failed',
    'The user aborted a request.',
    'CustomError: something went wrong',
    'PaymentRequiredException: blocked',
  ])('flags %j as raw', (msg) => {
    expect(looksLikeRawException(msg)).toBe(true)
  })

  it.each([
    'Workspace not found',
    'Token revoked',
    'Email address already in use',
    'Invitation expired',
    "We couldn't reach the backend. Try again.",
    'Error loading workspaces', // starts with "Error" but no colon — passthrough
  ])('passes %j through', (msg) => {
    expect(looksLikeRawException(msg)).toBe(false)
  })

  it('flags a message with an "at functionName (" stack fragment', () => {
    expect(
      looksLikeRawException(
        'Something broke\n    at handleClick (Button.tsx:42:5)',
      ),
    ).toBe(true)
  })

  it('flags a message with a file:line:col stack fragment', () => {
    expect(
      looksLikeRawException('Failed somewhere at app.bundle.js:120:33'),
    ).toBe(true)
  })

  it('flags an empty / whitespace-only message as raw', () => {
    expect(looksLikeRawException('')).toBe(true)
    expect(looksLikeRawException('   ')).toBe(true)
  })
})

describe('toUserMessage', () => {
  it('returns the fallback when err is a built-in Error subclass', () => {
    // Caught directly: `new TypeError('...')` has `name === 'TypeError'`
    // even though `.message` doesn't carry the prefix. We hide the whole
    // thing behind the fallback.
    expect(toUserMessage(new TypeError("Cannot read properties of undefined"), FB)).toBe(FB)
    expect(toUserMessage(new ReferenceError('foo is not defined'), FB)).toBe(FB)
  })

  it('returns the fallback when the message itself looks raw', () => {
    // Re-thrown from another layer — the message DOES carry the prefix.
    expect(toUserMessage(new Error('TypeError: Cannot read properties'), FB)).toBe(FB)
    expect(toUserMessage(new Error('ENOENT: no such file or directory'), FB)).toBe(FB)
  })

  it('returns the fallback when err is undefined', () => {
    expect(toUserMessage(undefined, FB)).toBe(FB)
  })

  it('returns the fallback when err is null', () => {
    expect(toUserMessage(null, FB)).toBe(FB)
  })

  it('passes a validated backend message through unchanged', () => {
    expect(toUserMessage(new Error('Workspace not found'), FB)).toBe(
      'Workspace not found',
    )
  })

  it('handles plain-string thrown values', () => {
    expect(toUserMessage('Token revoked', FB)).toBe('Token revoked')
    expect(toUserMessage('TypeError: foo', FB)).toBe(FB)
  })

  it('handles non-Error objects via String(err)', () => {
    // A thrown plain object stringifies to "[object Object]" — not raw
    // exception text but also not useful; passes through unchanged so the
    // caller sees something rather than silently swallowing.
    expect(toUserMessage({ code: 'X' }, FB)).toBe('[object Object]')
  })
})

describe('extractRawDetails', () => {
  it('returns the underlying message even when toUserMessage hid it', () => {
    const err = new TypeError('Cannot read properties of undefined')
    expect(extractRawDetails(err)).toBe('Cannot read properties of undefined')
  })

  it('returns null when nothing useful is extractable', () => {
    expect(extractRawDetails(undefined)).toBeNull()
    expect(extractRawDetails(null)).toBeNull()
    expect(extractRawDetails('')).toBeNull()
    expect(extractRawDetails('   ')).toBeNull()
  })

  it('returns the string when err is a plain string', () => {
    expect(extractRawDetails('Token revoked')).toBe('Token revoked')
  })
})
