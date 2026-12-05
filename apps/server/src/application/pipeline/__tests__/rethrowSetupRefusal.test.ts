/**
 * The auditor stages are best-effort and swallow their own failures, except
 * a model this install cannot use, which must stop the run like any other
 * agent's (`rethrowSetupRefusal`).
 */
import { describe, expect, it } from 'vitest'
import { rethrowSetupRefusal } from '../orchestrator.js'
import { ModelUnavailableError } from '@server/application/modelVerification/availability.js'

describe('rethrowSetupRefusal', () => {
  it('lets a model-unavailable refusal through', () => {
    const refusal = new ModelUnavailableError('auditor', 'openrouter:openai/gpt-5.6-luna', 'noKey')
    expect(() => rethrowSetupRefusal(refusal)).toThrow(refusal)
  })

  it('leaves an ordinary audit failure to the soft-failure path', () => {
    expect(() => rethrowSetupRefusal(new Error('judge returned garbage'))).not.toThrow()
  })
})
