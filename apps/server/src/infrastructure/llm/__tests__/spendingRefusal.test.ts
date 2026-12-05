/**
 * Telling our own account's refusal to spend apart from every other failed
 * model call. Only a 402 from a supplier that bills an account we hold
 * counts; another supplier's 402 is about the install's own account with
 * them. A queue that asks whether to retry gets the same answer it got
 * before the refusal had a name: no.
 */
import { describe, it, expect } from 'vitest'
import { APICallError, RetryError } from 'ai'
import { spendingRefusalOf, isPermanentModelError, ModelSpendingRefusedError } from '../index.js'

const apiError = (statusCode: number, code?: string) => new APICallError({
  message: 'refused', url: 'http://gateway.test', requestBodyValues: {}, statusCode,
  ...(code ? { data: { error: { code } } } : {}),
})

describe('spendingRefusalOf', () => {
  it('names a 402 from the supplier that bills our account, with its reason', () => {
    const refusal = spendingRefusalOf(apiError(402, 'daily_limit'), 'ottocloud:openai/gpt-4o-mini')
    expect(refusal).toBeInstanceOf(ModelSpendingRefusedError)
    expect(refusal?.reason).toBe('daily_limit')
    expect(refusal?.message).toBe('refused')
  })

  it('names a refusal that came after the SDK retried a busy provider', () => {
    const wrapped = new RetryError({ message: 'Failed after 2 attempts.', reason: 'maxRetriesExceeded', errors: [apiError(503), apiError(402, 'no_balance')] })
    expect(spendingRefusalOf(wrapped, 'ottocloud:openai/gpt-4o-mini')?.reason).toBe('no_balance')
  })

  it('leaves a reason out when the body names none', () => {
    expect(spendingRefusalOf(apiError(402), 'ottocloud:openai/gpt-4o-mini')?.reason).toBeUndefined()
  })

  it("does not name another supplier's 402", () => {
    expect(spendingRefusalOf(apiError(402, 'no_balance'), 'openrouter:openai/gpt-4o-mini')).toBeUndefined()
    expect(spendingRefusalOf(apiError(402, 'no_balance'), 'openai:gpt-4o-mini')).toBeUndefined()
  })

  it('does not name any other status, or a call made with a model object', () => {
    expect(spendingRefusalOf(apiError(429, 'no_balance'), 'ottocloud:openai/gpt-4o-mini')).toBeUndefined()
    expect(spendingRefusalOf(apiError(402, 'no_balance'), undefined)).toBeUndefined()
    expect(spendingRefusalOf(new Error('402'), 'ottocloud:openai/gpt-4o-mini')).toBeUndefined()
  })
})

describe('isPermanentModelError', () => {
  it('keeps a spending refusal permanent, as the 402 it came from was', () => {
    expect(isPermanentModelError(new ModelSpendingRefusedError('refused', 'no_balance'))).toBe(true)
  })
})
