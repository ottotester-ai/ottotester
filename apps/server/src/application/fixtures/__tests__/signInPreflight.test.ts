/**
 * The sign-in preflight sequence shared by the generate and execute
 * phases.
 *
 * The checks themselves are covered by their own suites; what matters here
 * is the SEQUENCE: that all three run rather than stopping at the first,
 * that each affected test is reported exactly once with the most actionable
 * reason, and that the wording an operator reads is the same wording both
 * phases emit. That last property is the whole reason this module exists —
 * a resume/replay run previously ran no checks at all and surfaced the raw
 * runtime assertion instead.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('@server/domain/testCases/index.js', () => ({ testCaseRepo: { findFixturePlanByRole: vi.fn() } }))

const {
  findSignInPreflightBlocks,
  hasRoleTaggedTests,
  describeUnresolvableSignInEntry,
} = await import('../signInPreflight.js')
const { getEnvKey } = await import('../runtime.js')
const { normalizeRole } = await import('@server/db/normalizeRole.js')

import type { TestCaseRow } from '@server/db/models/TestCase.js'

function test_(over: Partial<TestCaseRow> & { _id: string; name: string }): TestCaseRow {
  return { type: 'test', dependencies: [], ...over } as TestCaseRow
}
function fixture(over: Partial<TestCaseRow> & { _id: string; name: string }): TestCaseRow {
  return { type: 'fixture', dependencies: [], ...over } as TestCaseRow
}

const setupRoles = (...roles: string[]) => new Set(roles.map(normalizeRole))

const applicantEnv: Record<string, string> = {
  [getEnvKey('Applicant', 'USERNAME')]: 'a@example.com',
  [getEnvKey('Applicant', 'PASSWORD')]: 'pw',
}

describe('findSignInPreflightBlocks — reports every affected test', () => {
  it('returns nothing when every role can sign in', () => {
    const tc = test_({ _id: 't1', name: 'Applicant submits', role: 'Applicant' })
    expect(findSignInPreflightBlocks([tc], applicantEnv, setupRoles('Applicant'))).toEqual([])
  })

  it('names a role with no sign-in details saved', () => {
    const tc = test_({ _id: 't1', name: 'Vendor flow', role: 'Vendor' })
    const [block] = findSignInPreflightBlocks([tc], applicantEnv, setupRoles('Applicant'))
    expect(block).toMatchObject({ testCaseId: 't1', testCaseName: 'Vendor flow' })
    expect(block!.reason).toMatch(/no sign-in details are saved/i)
  })

  it('names a role whose details exist but has no sign-in setup', () => {
    const tc = test_({ _id: 't1', name: 'Applicant submits', role: 'Applicant' })
    const [block] = findSignInPreflightBlocks([tc], applicantEnv, setupRoles())
    expect(block!.reason).toMatch(/no sign-in\s+setup was created/i)
  })

  it('names a curated sign-in helper with no address to navigate to', () => {
    const fx = fixture({
      _id: 'fx1', name: 'Login as Applicant', role: 'Applicant', sourceLibraryId: 'loginGov',
    })
    const [block] = findSignInPreflightBlocks([fx], applicantEnv, setupRoles('Applicant'))
    expect(block).toMatchObject({ testCaseId: 'fx1' })
    expect(block!.reason).toMatch(/could not find the sign-in web address/i)
  })

  it('reports ALL affected tests rather than stopping at the first', () => {
    // The observed failure mode was learning about one problem per failed
    // run. A replay with two different problems must name both.
    const noDetails = test_({ _id: 't1', name: 'Vendor flow', role: 'Vendor' })
    const noSetup = test_({ _id: 't2', name: 'Applicant submits', role: 'Applicant' })
    const noAddress = fixture({
      _id: 'fx1', name: 'Login as Applicant', role: 'Applicant', sourceLibraryId: 'loginGov',
    })

    const blocks = findSignInPreflightBlocks([noDetails, noSetup, noAddress], applicantEnv, setupRoles())
    expect(blocks.map(b => b.testCaseId).sort()).toEqual(['fx1', 't1', 't2'])
  })

  it('reports a test once, with the most actionable reason', () => {
    // A role with NO details also has no setup. The operator should be sent
    // to add the details — not told about a setup built from details that
    // do not exist.
    const tc = test_({ _id: 't1', name: 'Vendor flow', role: 'Vendor' })
    const blocks = findSignInPreflightBlocks([tc], applicantEnv, setupRoles())
    expect(blocks).toHaveLength(1)
    expect(blocks[0]!.reason).toMatch(/no sign-in details are saved/i)
  })

  it('leaves untagged tests alone', () => {
    const tc = test_({ _id: 't1', name: 'Public landing renders' })
    expect(findSignInPreflightBlocks([tc], {}, setupRoles())).toEqual([])
  })

  it('keeps every reason free of contributor vocabulary', () => {
    const blocks = findSignInPreflightBlocks(
      [
        test_({ _id: 't1', name: 'Vendor flow', role: 'Vendor' }),
        test_({ _id: 't2', name: 'Applicant submits', role: 'Applicant' }),
        fixture({ _id: 'fx1', name: 'Login as Applicant', role: 'Applicant', sourceLibraryId: 'loginGov' }),
      ],
      applicantEnv,
      setupRoles(),
    )
    expect(blocks).toHaveLength(3)
    for (const b of blocks) {
      expect(b.reason).not.toMatch(/env var|assertCredentialEnv|AUTH_|dependency|binding|preflight/i)
    }
  })
})

describe('hasRoleTaggedTests — the short-circuit that keeps a no-auth run free', () => {
  it('is false when nothing carries a role, so no lookup is worth doing', () => {
    expect(hasRoleTaggedTests([test_({ _id: 't1', name: 'Public landing renders' })])).toBe(false)
    expect(hasRoleTaggedTests([])).toBe(false)
  })

  it('is true for a role-tagged test AND for a role-tagged sign-in helper', () => {
    expect(hasRoleTaggedTests([test_({ _id: 't1', name: 'x', role: 'Applicant' })])).toBe(true)
    // A curated helper is itself role-tagged and needs its address checked.
    expect(hasRoleTaggedTests([fixture({ _id: 'fx1', name: 'Login', role: 'Applicant' })])).toBe(true)
  })

  it('ignores a whitespace-only role', () => {
    expect(hasRoleTaggedTests([test_({ _id: 't1', name: 'x', role: '   ' })])).toBe(false)
  })
})

describe('describeUnresolvableSignInEntry', () => {
  it('names the role and what to do, in plain words', () => {
    const msg = describeUnresolvableSignInEntry('grantee')
    expect(msg).toContain('"grantee"')
    expect(msg).toMatch(/add the sign-in web address/i)
    expect(msg).not.toMatch(/env var|AUTH_|LOGIN_URL|signInEntryUrl/)
  })
})
