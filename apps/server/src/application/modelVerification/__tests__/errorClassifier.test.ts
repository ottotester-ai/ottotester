/**
 * errorClassifier — pure-function unit tests. Six error
 * classes, plus the status-code-first vs text-fallback ordering. */
import { describe, it, expect } from 'vitest'
import { classifyError, isOutputLimitReached } from '../errorClassifier.js'

describe('classifyError', () => {
  describe('status-code path (most reliable)', () => {
    it('classifies 401 as auth', () => {
      const e = Object.assign(new Error('Unauthorized'), { status: 401 })
      const result = classifyError(e)
      expect(result.errorClass).toBe('auth')
    })

    it('classifies 403 as auth', () => {
      const e = Object.assign(new Error('Forbidden'), { status: 403 })
      expect(classifyError(e).errorClass).toBe('auth')
    })

    it('classifies 429 as quota', () => {
      const e = Object.assign(new Error('Too Many Requests'), { status: 429 })
      expect(classifyError(e).errorClass).toBe('quota')
    })

    it('classifies 404 as modelNotFound', () => {
      const e = Object.assign(new Error('Not Found'), { status: 404 })
      expect(classifyError(e).errorClass).toBe('modelNotFound')
    })

    it('reads status from nested response.status', () => {
      const e = Object.assign(new Error('Boom'), { response: { status: 401 } })
      expect(classifyError(e).errorClass).toBe('auth')
    })
  })

  describe('text-substring path', () => {
    it('classifies "Incorrect API key provided" as auth', () => {
      const e = new Error('Incorrect API key provided: sk-xxx')
      expect(classifyError(e).errorClass).toBe('auth')
    })

    it('classifies "invalid_api_key" as auth', () => {
      const e = new Error('Error code: invalid_api_key')
      expect(classifyError(e).errorClass).toBe('auth')
    })

    it('classifies "model does not exist" as modelNotFound', () => {
      const e = new Error('The model `gpt-fake` does not exist')
      expect(classifyError(e).errorClass).toBe('modelNotFound')
    })

    it('classifies "model not found" as modelNotFound', () => {
      const e = new Error('Model not found')
      expect(classifyError(e).errorClass).toBe('modelNotFound')
    })

    it('classifies "rate limit" as quota', () => {
      const e = new Error('rate limit exceeded')
      expect(classifyError(e).errorClass).toBe('quota')
    })

    it('classifies "insufficient_quota" as quota', () => {
      const e = new Error('You exceeded your current quota, please check your plan: insufficient_quota')
      expect(classifyError(e).errorClass).toBe('quota')
    })

    it('classifies ENOTFOUND as network', () => {
      const e = new Error('getaddrinfo ENOTFOUND api.openai.com')
      expect(classifyError(e).errorClass).toBe('network')
    })

    it('classifies ECONNREFUSED as network', () => {
      const e = new Error('connect ECONNREFUSED 127.0.0.1:443')
      expect(classifyError(e).errorClass).toBe('network')
    })

    it('classifies "fetch failed" as network', () => {
      const e = new Error('fetch failed')
      expect(classifyError(e).errorClass).toBe('network')
    })
  })

  describe('unknown fallback', () => {
    it('returns unknown for an unrecognized error', () => {
      const e = new Error('Provider went sideways for reasons unknown')
      expect(classifyError(e).errorClass).toBe('unknown')
    })

    it('returns unknown for a non-Error throw', () => {
      const result = classifyError({ weird: 'shape' })
      expect(result.errorClass).toBe('unknown')
      expect(result.rawMessage).toContain('weird')
    })

    it('returns unknown for a string throw', () => {
      const result = classifyError('something went wrong')
      expect(result.errorClass).toBe('unknown')
      expect(result.rawMessage).toBe('something went wrong')
    })
  })

  describe('captures raw message in every case', () => {
    it('preserves the original error message verbatim', () => {
      const e = new Error('Specific message')
      expect(classifyError(e).rawMessage).toBe('Specific message')
    })
  })
})

describe('isOutputLimitReached', () => {
  it('matches the AI-SDK "could not finish the message" max_tokens error', () => {
    // The exact message a reasoning model (gpt-5.x) throws against the
    // tiny probe — the false negative this fix targets.
    const e = new Error(
      'Could not finish the message because max_tokens or model output limit was reached. Please try again with higher max_tokens.',
    )
    expect(isOutputLimitReached(e)).toBe(true)
  })

  it('matches assorted TRUNCATION phrasings (the model ran, then got cut off)', () => {
    for (const msg of [
      'max_tokens reached',
      'output limit was reached',
      'finish_reason: length',
      'Stop reason: max_tokens',
    ]) {
      expect(isOutputLimitReached(new Error(msg))).toBe(true)
    }
  })

  it('does NOT match PARAMETER-VALIDATION errors that merely mention max_tokens', () => {
    // The model was REJECTED, not run — must NOT count as working.
    // The distinguisher is "reached" /
    // "could not finish" vs "must be" / "is N".
    expect(isOutputLimitReached(new Error('The maximum output tokens for this model is 8192'))).toBe(false)
    expect(isOutputLimitReached(new Error('max_tokens must be a positive integer less than 8192'))).toBe(false)
    expect(isOutputLimitReached(new Error('Invalid value for maxOutputTokens'))).toBe(false)
  })

  it('does NOT swallow a quota / rate-limit error (bare "limit" must not match)', () => {
    expect(isOutputLimitReached(new Error('rate limit exceeded'))).toBe(false)
    expect(isOutputLimitReached(new Error('You exceeded your current quota'))).toBe(false)
    // Belt-and-suspenders: a quota error still classifies as quota.
    expect(classifyError(new Error('rate limit exceeded')).errorClass).toBe('quota')
  })

  it('does NOT match auth / network / model-not-found errors', () => {
    expect(isOutputLimitReached(new Error('Incorrect API key provided'))).toBe(false)
    expect(isOutputLimitReached(new Error('getaddrinfo ENOTFOUND api.openai.com'))).toBe(false)
    expect(isOutputLimitReached(new Error('The model `gpt-fake` does not exist'))).toBe(false)
  })

  it('tolerates non-Error throws', () => {
    expect(isOutputLimitReached('max_tokens reached')).toBe(true)
    expect(isOutputLimitReached({ weird: 'shape' })).toBe(false)
    expect(isOutputLimitReached(null)).toBe(false)
  })
})
