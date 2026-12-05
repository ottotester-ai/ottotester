/**
 * findSignInBlocksForTests — the sign-in check run from saved data alone,
 * shared by the retry route and the Resume pick.
 *
 * What it has to get right is whose saved logins it checks against. A
 * Resume passes the run's own prepared logins, which must be used as they
 * are and not changed for the caller. The retry route passes none, and
 * must see a login fixed a moment ago, so it loads the current ones. The
 * real rules and wording run; only the database lookups are stood in for.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { TestCaseRow } from '@server/db/models/TestCase.js'

const repo = vi.hoisted(() => ({
  getCredentials: vi.fn(async (): Promise<unknown[]> => []),
  findFixturePlans: vi.fn(async (): Promise<unknown[]> => []),
  findFixturePlanByRole: vi.fn(async (): Promise<unknown> => null),
}))
vi.mock('@server/domain/credentials/credentialsRepository.js', () => ({ getCredentials: repo.getCredentials }))
vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: { findFixturePlanByRole: repo.findFixturePlanByRole, findFixturePlans: repo.findFixturePlans },
}))

const { findSignInBlocksForTests } = await import('../service.js')
const { composeCredentialEnv } = await import('../runtime.js')

const admin = { id: 'cred-1', roles: ['Workspace Admin'], steps: [{ name: 'default', method: 'basic', username: 'u', password: 'p' }] }
const test = (role?: string): TestCaseRow =>
  ({ _id: `tc-${role ?? 'none'}`, name: `Signs in as ${role}`, type: 'test', role, variantId: 'variant-1' }) as TestCaseRow

beforeEach(() => {
  Object.values(repo).forEach(f => f.mockReset())
  repo.getCredentials.mockResolvedValue([])
  repo.findFixturePlans.mockResolvedValue([])
  repo.findFixturePlanByRole.mockResolvedValue({ _id: 'fx-1' })
})

describe('findSignInBlocksForTests', () => {
  it('does no lookups and blocks nothing when no test has a role', async () => {
    expect(await findSignInBlocksForTests('variant-1', [test()])).toEqual([])
    expect(repo.getCredentials).not.toHaveBeenCalled()
    expect(repo.findFixturePlanByRole).not.toHaveBeenCalled()
  })

  it("uses the run's prepared logins as given, without loading or changing them", async () => {
    const prepared = composeCredentialEnv([admin] as never)
    const before = { ...prepared }
    // A sign-in step with a saved address, which the check adds to the
    // logins it works on. It must land on a copy, not on the run's own.
    repo.findFixturePlans.mockResolvedValue([{ role: 'Workspace Admin', signInEntryUrl: 'https://example.test/login' }])

    expect(await findSignInBlocksForTests('variant-1', [test('Workspace Admin')], { authEnv: prepared })).toEqual([])
    expect(repo.getCredentials).not.toHaveBeenCalled()
    expect(prepared).toEqual(before)
  })

  it('checks a final environment as given, so a saved address it lacks cannot pass a helper that will not get it', async () => {
    const helper = { _id: 'fx-helper', name: 'Login as Workspace Admin', type: 'fixture', role: 'Workspace Admin', sourceLibraryId: 'okta' } as TestCaseRow
    const final = composeCredentialEnv([admin] as never)
    repo.findFixturePlans.mockResolvedValue([{ role: 'Workspace Admin', signInEntryUrl: 'https://example.test/login' }])

    // Resume's batch check adds saved addresses, so the helper passes there.
    expect(await findSignInBlocksForTests('variant-1', [helper], { authEnv: final })).toEqual([])
    // The execute and generate checks sign in with exactly this environment.
    const [block] = await findSignInBlocksForTests('variant-1', [helper], { authEnv: final, addSavedAddresses: false })
    expect(block!.reason).toContain('We could not find the sign-in web address for role "Workspace Admin"')
  })

  it('blocks a role the prepared logins do not have, with the usual reason', async () => {
    const [block] = await findSignInBlocksForTests('variant-1', [test('Wrokspace Admin')], {
      authEnv: composeCredentialEnv([admin] as never),
    })
    expect(block!.testCaseId).toBe('tc-Wrokspace Admin')
    expect(block!.reason).toContain('no sign-in details are saved for that name')
  })

  it('loads the current saved logins when none are given', async () => {
    repo.getCredentials.mockResolvedValue([admin])
    expect(await findSignInBlocksForTests('variant-1', [test('Workspace Admin')])).toEqual([])
    expect(repo.getCredentials).toHaveBeenCalledWith('variant-1')
  })

  it('blocks a role with saved logins but no sign-in step', async () => {
    repo.getCredentials.mockResolvedValue([admin])
    repo.findFixturePlanByRole.mockResolvedValue(null)
    const [block] = await findSignInBlocksForTests('variant-1', [test('Workspace Admin')])
    expect(block!.reason).toContain('no sign-in setup was created for that name')
  })
})
