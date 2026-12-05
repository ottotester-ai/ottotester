/**
 * Sorting a failed model call into the few kinds a person can act on:
 * no response, provider busy, connection dropped, or other. The
 * document-read screen words these; the raw error stays server-side.
 */
import { describe, it, expect } from 'vitest'
import { APICallError, NoObjectGeneratedError, RetryError } from 'ai'
import { classifyModelFailure, LlmGateTimeoutError } from '../index.js'

const apiError = (statusCode?: number) => new APICallError({
  message: 'provider error', url: 'http://provider.test', requestBodyValues: {},
  ...(statusCode !== undefined ? { statusCode } : {}),
})

describe('classifyModelFailure', () => {
  it('calls an empty answer, or the gate running out of time, no response', () => {
    const empty = new NoObjectGeneratedError({
      message: 'No object generated: the model did not return a response.',
      response: { id: 'r', timestamp: new Date(), modelId: 'm' },
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      finishReason: 'stop',
    } as ConstructorParameters<typeof NoObjectGeneratedError>[0])
    expect(classifyModelFailure(empty)).toBe('no-response')
    expect(classifyModelFailure(new LlmGateTimeoutError(300_000))).toBe('no-response')
  })

  it('calls a rate limit or an overloaded provider busy', () => {
    for (const code of [429, 502, 503, 504, 529]) expect(classifyModelFailure(apiError(code)), String(code)).toBe('busy')
  })

  it('judges the last error when the SDK gave up retrying, so an exhausted rate limit is still busy', () => {
    const last = apiError(429)
    const wrapped = new RetryError({ message: 'Failed after 3 attempts.', reason: 'maxRetriesExceeded', errors: [apiError(503), apiError(429), last] })
    expect(classifyModelFailure(wrapped)).toBe('busy')
    const dropped = new RetryError({ message: 'Failed after 3 attempts.', reason: 'maxRetriesExceeded', errors: [apiError()] })
    expect(classifyModelFailure(dropped)).toBe('connection')
  })

  it('calls a request that never completed a dropped connection', () => {
    expect(classifyModelFailure(apiError())).toBe('connection')
    expect(classifyModelFailure(new TypeError('fetch failed'))).toBe('connection')
    expect(classifyModelFailure(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe('connection')
  })

  it('calls anything else other', () => {
    expect(classifyModelFailure(apiError(400))).toBe('other')
    expect(classifyModelFailure(new Error('something odd'))).toBe('other')
    expect(classifyModelFailure('not an error')).toBe('other')
  })
})
