/**
 * `isSignInStep`, the one rule for telling a sign-in step from a data setup
 * step. It lives in @ottotester/shared-types so the server (which saves and
 * heals by it) and the test detail screen (which labels by it) agree. The
 * package has no test runner of its own, so its rules are tested here, as
 * `parseRoleList.test.ts` tests the role-name rules.
 */
import { describe, it, expect } from 'vitest'
import { isSignInStep } from '@ottotester/shared-types'

describe('isSignInStep', () => {
  it('is a sign-in step: a fixture with a role and no state', () => {
    expect(isSignInStep({ type: 'fixture', role: 'admin' })).toBe(true)
  })

  it('is a data setup step, not a sign-in step, when the fixture provides a state', () => {
    expect(isSignInStep({ type: 'fixture', role: 'admin', stateId: 'leave-type:exists' })).toBe(false)
  })

  it('is not a sign-in step when the fixture has no role', () => {
    expect(isSignInStep({ type: 'fixture' })).toBe(false)
    expect(isSignInStep({ type: 'fixture', role: '' })).toBe(false)
  })

  it('is never a sign-in step for a normal test, even one with a role', () => {
    expect(isSignInStep({ type: 'test', role: 'admin' })).toBe(false)
  })
})
