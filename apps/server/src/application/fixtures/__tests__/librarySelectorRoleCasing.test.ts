/**
 * A built-in sign-in helper is filled in with the same role spelling its
 * dependent tests hold.
 *
 * The helper saves its session to `.auth/{{ROLE}}.json` and each test loads
 * the file named by its own role, letter for letter; Linux file names are
 * case-sensitive. An install from before login keys existed can hold a
 * login's sign-in step as "admin" while the login is named "Admin". New
 * tests take the step's casing, so a replacement helper must too, or it
 * saves a file no test loads.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { getStorageStatePath } from '../runtime.js'

const repo = vi.hoisted(() => ({
  linkToLogin: vi.fn(),
  upsertFixturePlanByRole: vi.fn(async (input: Record<string, unknown>) => ({ _id: 'fx-1', ...input })),
  markScripted: vi.fn(async () => {}),
  findFixturePlanByRole: vi.fn(async () => null),
}))

vi.mock('@server/domain/testCases/caseRepository.js', () => ({ testCaseRepo: repo }))
vi.mock('@server/domain/systemFixtures/fixtureRepository.js', () => ({
  findById: async () => ({
    _id: 'okta',
    name: 'Okta',
    version: 2,
    specTemplate: "await page.context().storageState({ path: '.auth/{{ROLE}}.json' })",
  }),
}))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  hashTestScript: () => 'hash',
  findOrCreateByContentHash: async () => ({ _id: 'script-1' }),
  findById: async () => null,
}))
vi.mock('@server/domain/testPlans/planRepository.js', () => ({
  TestPlanRepository: class { async ensure() { return { _id: 'plan-1' } } },
}))

const { copyLibraryFixtureToVariant } = await import('../librarySelector.js')

const args = { workspaceId: 'ws', applicationId: 'app', variantId: 'v1', runId: 'run-1', log: () => {}, libraryId: 'okta' }

beforeEach(() => {
  repo.linkToLogin.mockReset()
  repo.upsertFixturePlanByRole.mockClear()
})

describe('copyLibraryFixtureToVariant', () => {
  it("fills the helper with the casing of the login's existing sign-in step, which its tests load", async () => {
    // Login "Admin"; its sign-in step, and so its tests, stored as "admin".
    repo.linkToLogin.mockResolvedValue({ role: 'admin', loginId: 'login-1' })
    const result = await copyLibraryFixtureToVariant({ ...args, role: 'Admin' })

    expect(repo.linkToLogin).toHaveBeenCalledWith('v1', 'Admin')
    expect(result!.scriptCode).toContain(`'${getStorageStatePath('admin')}'`)
    expect(result!.scriptCode).not.toContain(getStorageStatePath('Admin'))
    expect(repo.upsertFixturePlanByRole).toHaveBeenCalledWith(expect.objectContaining({ role: 'admin' }))
  })

  it('keeps the role as given when it matches no saved login', async () => {
    repo.linkToLogin.mockResolvedValue({ role: 'Guest' })
    const result = await copyLibraryFixtureToVariant({ ...args, role: ' Guest ' })
    expect(result!.scriptCode).toContain(`'${getStorageStatePath('Guest')}'`)
  })
})
