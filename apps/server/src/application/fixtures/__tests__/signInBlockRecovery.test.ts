/**
 * Recovery-eligibility predicates — `isLegacySignInBlockedReason`
 * and `canRetrySignInBlock`. Pure functions; no DB.
 *
 * The load-bearing cases (from the Codex review):
 *  - a stale reason naming the OLD role (left after the role was cleared)
 *    still classifies as a sign-in block, because the matcher keys off the
 *    template SHAPE, not a value recomputed from the current role;
 *  - a generation-failure reason is NEVER mistaken for a recoverable
 *    sign-in block;
 *  - `blockedKind` wins when present, so a generation block is never
 *    retryable even if its reason happens to look sign-in-shaped.
 */
import { describe, it, expect } from 'vitest'
import { describeRoleSignInProblem } from '../runtime.js'
import {
  describeUnresolvableSignInEntry,
  isLegacySignInBlockedReason,
  canRetrySignInBlock,
} from '../signInPreflight.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'

describe('isLegacySignInBlockedReason', () => {
  it('matches every sign-in-preflight template, for any role text', () => {
    for (const role of ['Applicant', 'Power User', 'admin']) {
      expect(isLegacySignInBlockedReason(describeRoleSignInProblem(role, 'no-credential'))).toBe(true)
      expect(isLegacySignInBlockedReason(describeRoleSignInProblem(role, 'no-sign-in-setup'))).toBe(true)
      expect(isLegacySignInBlockedReason(describeUnresolvableSignInEntry(role))).toBe(true)
    }
  })

  it('still matches a reason naming the OLD role after the role was cleared', () => {
    // The role PATCH does not clear blockedReason, so a cleared-role row
    // keeps a reason naming the old role. Template-shape matching still
    // recognizes it; recomputing from the (now-empty) role would not.
    expect(isLegacySignInBlockedReason(describeRoleSignInProblem('Applicant', 'no-credential'))).toBe(true)
  })

  it('does NOT match a generation-failure reason', () => {
    expect(isLegacySignInBlockedReason('Failed to generate after 3 attempts: timeout')).toBe(false)
    expect(isLegacySignInBlockedReason('Generator called done without producing a spec file after 2 attempt(s)')).toBe(false)
  })

  it('is anchored — a template embedded in a larger string does not match', () => {
    expect(isLegacySignInBlockedReason('NOTE: ' + describeRoleSignInProblem('Applicant', 'no-credential'))).toBe(false)
  })

  it('is false for empty / nullish', () => {
    expect(isLegacySignInBlockedReason('')).toBe(false)
    expect(isLegacySignInBlockedReason(undefined)).toBe(false)
    expect(isLegacySignInBlockedReason(null)).toBe(false)
  })
})

describe('canRetrySignInBlock', () => {
  const row = (o: Partial<TestCaseRow>): Pick<TestCaseRow, 'status' | 'blockedKind' | 'blockedReason'> =>
    ({ status: 'blocked', ...o }) as Pick<TestCaseRow, 'status' | 'blockedKind' | 'blockedReason'>

  it('true for a sign-in-kind block', () => {
    expect(canRetrySignInBlock(row({ blockedKind: 'sign-in' }))).toBe(true)
  })

  it('false for a generation-kind block — even if the reason looks sign-in-shaped', () => {
    expect(canRetrySignInBlock(row({
      blockedKind: 'generation',
      blockedReason: describeRoleSignInProblem('X', 'no-credential'),
    }))).toBe(false)
  })

  it('legacy (no kind): true for a reason worded as it was before blocked reasons had a kind', () => {
    // The no-sign-in-setup sentence has been reworded since; a row blocked
    // back then still holds the old text.
    const old =
      'This test signs in as "Applicant", and the sign-in details are saved, but no sign-in ' +
      'setup was created for that name — so the test would run signed out. Run again so ' +
      'OttoTester can build the sign-in step, or add it yourself in Test Data.'
    expect(old).not.toBe(describeRoleSignInProblem('Applicant', 'no-sign-in-setup'))
    expect(canRetrySignInBlock(row({ blockedReason: old }))).toBe(true)
  })

  it('legacy (no kind): true when the reason is a sign-in template', () => {
    expect(canRetrySignInBlock(row({ blockedReason: describeRoleSignInProblem('Applicant', 'no-credential') }))).toBe(true)
  })

  it('legacy (no kind): false for a generation reason', () => {
    expect(canRetrySignInBlock(row({ blockedReason: 'Failed to generate after 3 attempts: boom' }))).toBe(false)
  })

  it('false unless status is blocked', () => {
    expect(canRetrySignInBlock({ status: 'scripted', blockedKind: 'sign-in' } as Pick<TestCaseRow, 'status' | 'blockedKind' | 'blockedReason'>)).toBe(false)
    expect(canRetrySignInBlock({ status: 'planned' } as Pick<TestCaseRow, 'status' | 'blockedKind' | 'blockedReason'>)).toBe(false)
  })
})
