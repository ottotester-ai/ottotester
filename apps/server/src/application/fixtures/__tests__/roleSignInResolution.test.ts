/**
 * The shared role sign-in resolution: `classifyRoleSignIn`,
 * `describeRoleSignInProblem`, and the `findRoleTaggedTestsWithoutSignIn`
 * preflight.
 *
 * The bug: when a role-tagged test's role resolved to no sign-in fixture,
 * the planner's persist step dropped the link SILENTLY. The test persisted
 * with no sign-in wired, ran signed out, and failed at the app's login wall
 * with nothing naming the cause. These lock the two distinguishable failure
 * modes (no sign-in details vs. details-but-no-setup), the plain-language
 * wording the operator reads, and the preflight that flags the affected test
 * BEFORE it executes.
 *
 * All three are pure — no Mongo, no filesystem. Mirrors the sibling
 * `findMissingCredentialsForRoles` preflight test.
 */
import { describe, it, expect } from 'vitest'
import {
  classifyRoleSignIn,
  describeRoleSignInProblem,
  findRoleTaggedTestsWithoutSignIn,
  getEnvKey,
} from '../runtime.js'
import { normalizeRole } from '@server/db/normalizeRole.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'

function makeRegularTest(
  overrides: Partial<TestCaseRow> & { _id: string; name: string; role?: string },
): TestCaseRow {
  return { type: 'test', dependencies: [], ...overrides } as TestCaseRow
}

/** authEnv carrying sign-in details for `Applicant`. */
const applicantEnv: Record<string, string> = {
  [getEnvKey('Applicant', 'USERNAME')]: 'applicant@example.com',
  [getEnvKey('Applicant', 'PASSWORD')]: 'redacted',
}

/** The variant's roles that HAVE a sign-in fixture, folded with `normalizeRole`. */
const setupRoles = (...roles: string[]) => new Set(roles.map(normalizeRole))

describe('classifyRoleSignIn', () => {
  it('reports a missing credential ahead of a missing setup (the actionable one)', () => {
    // Both absent → the operator has to supply the sign-in details first;
    // the setup is built FROM them, so naming the setup would misdirect.
    expect(classifyRoleSignIn({ hasCredential: false, hasSignInSetup: false })).toBe('no-credential')
  })

  it('distinguishes details-present-but-no-setup from no details at all', () => {
    expect(classifyRoleSignIn({ hasCredential: true, hasSignInSetup: false })).toBe('no-sign-in-setup')
    expect(classifyRoleSignIn({ hasCredential: false, hasSignInSetup: true })).toBe('no-credential')
  })

  it('is ready when both are present', () => {
    expect(classifyRoleSignIn({ hasCredential: true, hasSignInSetup: true })).toBe('ready')
  })
})

describe('describeRoleSignInProblem', () => {
  it('names the role and what to do, in both modes', () => {
    const noCred = describeRoleSignInProblem('Applicant', 'no-credential')
    expect(noCred).toContain('"Applicant"')
    expect(noCred).toMatch(/no sign-in details are saved/i)
    expect(noCred).toMatch(/spelling/i) // nudge for the saved-under-another-name case

    const noSetup = describeRoleSignInProblem('Applicant', 'no-sign-in-setup')
    expect(noSetup).toContain('"Applicant"')
    expect(noSetup).toMatch(/no sign-in\s+setup was created/i)
    expect(noSetup).toMatch(/run signed out/i) // states the consequence
    // Names the button that builds a sign-in step, as it reads on screen.
    expect(noSetup).toContain('Use New Test on the Tests page')
    expect(noSetup).not.toContain('Create tests')
  })

  it('leaks no contributor vocabulary to the operator', () => {
    for (const mode of ['no-credential', 'no-sign-in-setup'] as const) {
      const msg = describeRoleSignInProblem('Applicant', mode)
      expect(msg).not.toMatch(/dependency|binding|wired|env var|assertCredentialEnv|fixture|AUTH_/i)
    }
  })
})

describe('findRoleTaggedTestsWithoutSignIn', () => {
  it('flags a role-tagged test whose role has details but no sign-in setup', () => {
    const tc = makeRegularTest({ _id: 'tc1', name: 'Applicant submits', role: 'Applicant' })
    expect(findRoleTaggedTestsWithoutSignIn([tc], applicantEnv, setupRoles())).toEqual([
      { testCaseId: 'tc1', testCaseName: 'Applicant submits', role: 'Applicant' },
    ])
  })

  it('does not flag when a sign-in setup exists for the role', () => {
    const tc = makeRegularTest({ _id: 'tc1', name: 'Applicant submits', role: 'Applicant' })
    expect(findRoleTaggedTestsWithoutSignIn([tc], applicantEnv, setupRoles('Applicant'))).toEqual([])
  })

  it('does not flag on a mere case/whitespace difference', () => {
    // The setup is saved as `Applicant`; the test is tagged `applicant`.
    // Once folded these are the same role and MUST NOT read as missing.
    const tc = makeRegularTest({ _id: 'tc1', name: 'Applicant submits', role: 'applicant' })
    expect(findRoleTaggedTestsWithoutSignIn([tc], applicantEnv, setupRoles('Applicant'))).toEqual([])
  })

  it('leaves a role with NO details to the credential preflight (never double-reports)', () => {
    // No sign-in details AND no setup → this preflight stays silent so the
    // operator gets the one actionable message, not two.
    const tc = makeRegularTest({ _id: 'tc1', name: 'Vendor flow', role: 'Vendor' })
    expect(findRoleTaggedTestsWithoutSignIn([tc], applicantEnv, setupRoles())).toEqual([])
  })

  it('skips fixtures and untagged tests', () => {
    const fixture = { _id: 'fx', name: 'Login as Applicant', type: 'fixture', role: 'Applicant' } as TestCaseRow
    const untagged = makeRegularTest({ _id: 'tc2', name: 'Public landing renders' })
    expect(findRoleTaggedTestsWithoutSignIn([fixture, untagged], applicantEnv, setupRoles())).toEqual([])
  })

  it('identifies each affected test individually when several roles are unresolved', () => {
    const env = {
      ...applicantEnv,
      [getEnvKey('Reviewer', 'USERNAME')]: 'reviewer@example.com',
    }
    const a = makeRegularTest({ _id: 'a', name: 'Applicant submits', role: 'Applicant' })
    const b = makeRegularTest({ _id: 'b', name: 'Reviewer approves', role: 'Reviewer' })
    const ok = makeRegularTest({ _id: 'c', name: 'Applicant views status', role: 'Applicant' })
    // Only `Applicant` has a setup → the Reviewer test is flagged, and the
    // two Applicant tests are not.
    expect(findRoleTaggedTestsWithoutSignIn([a, b, ok], env, setupRoles('Applicant'))).toEqual([
      { testCaseId: 'b', testCaseName: 'Reviewer approves', role: 'Reviewer' },
    ])
  })
})
