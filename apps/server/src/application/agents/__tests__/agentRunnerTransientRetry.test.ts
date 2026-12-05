/**
 * `isTransientLlmResponseError` — the classifier that decides whether a
 * failed LLM call is worth re-asking.
 *
 * The risk surface of the retry fix is exactly this boolean: retry too
 * little and a transient provider hiccup discards a whole multi-iteration
 * run (the bug); retry too much and a genuinely fatal error (auth, bad
 * request) burns tokens looping. So the classifier must be NARROW and
 * POSITIVE — transient response/parse/network/5xx → true; everything
 * else → false. The retry wrapper itself is a thin loop around this.
 */
import { describe, it, expect } from 'vitest'
import { APICallError, JSONParseError, TypeValidationError } from 'ai'
import { z } from 'zod'
import {
  isTransientLlmResponseError,
  describeLlmResponseError,
  LlmCallTimeoutError,
  LlmCallCancelledError,
} from '@server/application/agents/agentRunner.js'

describe('isTransientLlmResponseError — transient (retryable)', () => {
  it('flags malformed/empty provider response bodies', () => {
    for (const m of [
      'Invalid JSON response',
      'JSON parse error: unexpected token < in JSON at position 0',
      'Could not parse the response',
      'No object generated',
      'Empty model response',
      'Malformed response body',
    ]) {
      expect(isTransientLlmResponseError(new Error(m)), m).toBe(true)
    }
  })

  it('flags dropped-connection / network errors', () => {
    for (const m of ['fetch failed', 'socket hang up', 'ECONNRESET', 'ETIMEDOUT', 'network error']) {
      expect(isTransientLlmResponseError(new Error(m)), m).toBe(true)
    }
  })

  it('flags 5xx provider/server errors (statusCode or status)', () => {
    expect(isTransientLlmResponseError({ statusCode: 500, message: 'x' })).toBe(true)
    expect(isTransientLlmResponseError({ statusCode: 503 })).toBe(true)
    expect(isTransientLlmResponseError({ status: 502 })).toBe(true)
  })

  it('flags a 2xx response that still threw (body arrived but could not be read)', () => {
    // The AI SDK wraps an unreadable-but-successful response as an error
    // carrying the SUCCESS status code, with the real parse/validation
    // failure in `cause`. Both shapes must read as transient.
    expect(isTransientLlmResponseError({ statusCode: 200 })).toBe(true)
    expect(isTransientLlmResponseError({ statusCode: 204 })).toBe(true)
    expect(isTransientLlmResponseError({
      statusCode: 200,
      message: 'Failed to process successful response',
      cause: { name: 'AI_JSONParseError', message: 'JSON parsing failed', text: '<html>502 Bad Gateway</html>' },
    })).toBe(true)
    expect(isTransientLlmResponseError({
      statusCode: 200,
      message: 'Failed to process successful response',
      cause: { name: 'AI_TypeValidationError', message: 'Type validation failed' },
    })).toBe(true)
  })

  it('flags a wrapped parse failure with no status, via the cause message', () => {
    expect(isTransientLlmResponseError({
      message: 'Failed to process successful response',
      cause: { message: 'No object generated' },
    })).toBe(true)
  })
})

describe('isTransientLlmResponseError — fatal / handled-elsewhere (NOT retried)', () => {
  it('does NOT retry cancellation or wall-clock timeout (handled separately)', () => {
    expect(isTransientLlmResponseError(new LlmCallTimeoutError(120_000, 'generator', 5))).toBe(false)
    expect(isTransientLlmResponseError(new LlmCallCancelledError('generator', 5))).toBe(false)
  })

  it('does NOT retry 429 (own backoff path) or 4xx (auth / bad request)', () => {
    expect(isTransientLlmResponseError({ statusCode: 429 })).toBe(false)
    expect(isTransientLlmResponseError({ statusCode: 401 })).toBe(false)
    expect(isTransientLlmResponseError({ statusCode: 400, message: 'bad request' })).toBe(false)
  })

  it('does NOT retry an unrecognized error', () => {
    expect(isTransientLlmResponseError(new Error('something we do not recognize'))).toBe(false)
    expect(isTransientLlmResponseError(undefined)).toBe(false)
    expect(isTransientLlmResponseError(null)).toBe(false)
    expect(isTransientLlmResponseError('plain string')).toBe(false)
  })
})

describe('describeLlmResponseError — safe, content-free', () => {
  it('reports shape for a wrapped JSON-parse failure without echoing the body', () => {
    const secret = 'sk-live-SUPERSECRET-should-never-appear'
    const out = describeLlmResponseError({
      statusCode: 200,
      responseHeaders: { 'content-type': 'text/html' },
      cause: { name: 'AI_JSONParseError', message: 'parse failed', text: `<html>${secret}</html>` },
    })
    expect(out).toContain('status=200')
    expect(out).toContain('cause=AI_JSONParseError')
    expect(out).toContain('contentType=text/html')
    expect(out).toContain('bodyShape=html')
    expect(out).toMatch(/bodyLen=\d+/)
    // The whole point: the body (and any secret in it) never appears.
    expect(out).not.toContain(secret)
  })

  it('reports the failing field paths for a schema-validation failure, never the values', () => {
    const out = describeLlmResponseError({
      statusCode: 200,
      cause: {
        name: 'AI_TypeValidationError',
        cause: { issues: [{ path: ['choices', 0, 'message'], message: 'Required' }] },
      },
    })
    expect(out).toContain('cause=AI_TypeValidationError')
    expect(out).toContain('fields=choices.0.message')
  })

  it('handles a bare error with nothing to describe', () => {
    expect(describeLlmResponseError(new Error('boom'))).toBe('cause=Error')
    expect(describeLlmResponseError(undefined)).toBe('cause=unknown')
  })
})

// These build the ACTUAL AI SDK error classes rather than hand-built
// look-alikes, so the classifier and the diagnostic are pinned to the real
// shapes: JSONParseError.text, TypeValidationError.cause (a ZodError with
// .issues), and APICallError.statusCode / responseHeaders / cause. Both SDK
// error messages embed the raw body or value, so these also prove the
// diagnostic never echoes them.
describe('against real AI SDK error shapes', () => {
  it('a real 2xx APICallError wrapping a JSONParseError is transient and described without the body', () => {
    const secret = 'sk-live-REAL-SECRET-should-never-appear'
    const apiErr = new APICallError({
      message: 'Failed to process successful response',
      url: 'https://provider.example/v1/chat',
      requestBodyValues: {},
      statusCode: 200,
      responseHeaders: { 'content-type': 'text/html' },
      cause: new JSONParseError({ text: `<html>${secret}</html>`, cause: new Error('Unexpected token <') }),
    })
    // The SDK itself will NOT retry a 200 — this is the gap the fix closes.
    expect(apiErr.isRetryable).toBe(false)
    expect(isTransientLlmResponseError(apiErr)).toBe(true)
    const out = describeLlmResponseError(apiErr)
    expect(out).toContain('status=200')
    expect(out).toContain('cause=AI_JSONParseError')
    expect(out).toContain('contentType=text/html')
    expect(out).toContain('bodyShape=html')
    expect(out).not.toContain(secret)
  })

  it('a real 2xx APICallError wrapping a TypeValidationError logs field paths, never the value', () => {
    const parsed = z.object({ message: z.string() }).safeParse({ note: 'secretvalue' })
    if (parsed.success) throw new Error('expected schema validation to fail')
    const apiErr = new APICallError({
      message: 'Failed to process successful response',
      url: 'https://provider.example/v1/chat',
      requestBodyValues: {},
      statusCode: 200,
      responseHeaders: { 'content-type': 'application/json' },
      cause: new TypeValidationError({ value: { note: 'secretvalue' }, cause: parsed.error }),
    })
    expect(isTransientLlmResponseError(apiErr)).toBe(true)
    const out = describeLlmResponseError(apiErr)
    expect(out).toContain('cause=AI_TypeValidationError')
    expect(out).toContain('fields=message')
    expect(out).not.toContain('secretvalue')
  })
})
