/**
 * Linking a test case to its saved login.
 *
 * Every row created or re-planned for a role stores the matching login's
 * fixed key as its role, and the login's id, so a later rename of the
 * login's role changes nothing the row uses. Lookups by role go through
 * the same match, so a caller passing the login's current name reaches
 * the row that holds its key. The model is stood in for here; the
 * upsert's overwrite branch against a real database is covered by the
 * startup update's integration test.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({
  created: [] as Array<Record<string, unknown>>,
  findFilters: [] as Array<Record<string, unknown>>,
  rows: [] as Array<Record<string, unknown>>,
  heldSignInStep: null as Record<string, unknown> | null,
  signInStep: null as Record<string, unknown> | null,
  // The test a person edits, found by id within its workspace.
  existing: null as Record<string, unknown> | null,
  updates: [] as Array<{ filter: Record<string, unknown>; update: Record<string, unknown>; options?: Record<string, unknown> }>,
}))

vi.mock('@server/db/models/TestCase.js', () => ({
  TestCase: {
    create: async (doc: Record<string, unknown>) => {
      state.created.push(doc)
      return { toObject: () => doc }
    },
    findOne: (filter: Record<string, unknown>) => {
      state.findFilters.push(filter)
      const q = { collation: () => q, select: () => q, lean: async () => ('workspaceId' in filter ? state.existing : '_id' in filter ? state.heldSignInStep : state.signInStep) }
      return q
    },
    find: (filter: Record<string, unknown>) => {
      state.findFilters.push(filter)
      const q = { select: () => q, lean: async () => state.rows }
      return q
    },
    updateOne: async (filter: Record<string, unknown>, update: Record<string, unknown>, options?: Record<string, unknown>) => {
      state.updates.push({ filter, update, ...(options ? { options } : {}) })
      return { matchedCount: 1 }
    },
  },
}))
vi.mock('@server/db/models/index.js', () => ({ Application: {} }))
vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({}))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))

/** One saved login, "Wrokspace Admin" renamed to "Workspace Admin". */
vi.mock('@server/domain/credentials/credentialsRepository.js', () => ({
  resolveLoginForRole: async (_variantId: string, role: string) =>
    ['workspace admin', 'wrokspace admin'].includes(role.trim().toLowerCase())
      ? { role: 'Wrokspace Admin', loginId: 'login-1' }
      : null,
}))

const { testCaseRepo } = await import('../caseRepository.js')

const base = { workspaceId: 'ws', planId: 'plan', applicationId: 'app', variantId: 'v1', name: 'Rename a team' }

beforeEach(() => {
  state.created = []
  state.findFilters = []
  state.rows = []
  state.heldSignInStep = null
  state.signInStep = null
  state.existing = null
  state.updates = []
})

describe('linking a test case to its saved login', () => {
  it("stores the login's key and id when a test is created under the login's current name", async () => {
    await testCaseRepo.create({ ...base, role: 'Workspace Admin' })
    expect(state.created[0]).toMatchObject({ role: 'Wrokspace Admin', loginId: 'login-1' })
  })

  it("writes the key in the exact casing of the login's sign-in step, so the test loads the session file the step saves", async () => {
    state.signInStep = { role: 'wrokspace admin' }
    await testCaseRepo.create({ ...base, role: 'Workspace Admin' })
    expect(state.created[0]).toMatchObject({ role: 'wrokspace admin', loginId: 'login-1' })
  })

  it('stores the same link for a sign-in step', async () => {
    await testCaseRepo.create({ ...base, name: 'Login as Workspace Admin', role: 'Workspace Admin', type: 'fixture' })
    expect(state.created[0]).toMatchObject({ role: 'Wrokspace Admin', loginId: 'login-1', type: 'fixture' })
  })

  it('keeps the given role, unlinked, when no saved login matches', async () => {
    await testCaseRepo.create({ ...base, role: ' Guest ' })
    expect(state.created[0]).toMatchObject({ role: 'Guest' })
    expect(state.created[0]!.loginId).toBeUndefined()
  })

  it("finds a sign-in step by the login's key when asked by its current name", async () => {
    await testCaseRepo.findFixturePlanByRole('v1', 'Workspace Admin')
    expect(state.findFilters[0]).toMatchObject({ type: 'fixture', role: 'wrokspace admin', stateId: { $exists: false } })
  })
})

describe('linking rows once their login is saved', () => {
  // Saved as "Admin", renamed to "Reviewer": its settings are named AUTH_ADMIN_*.
  const renamed = [{ id: 'login-1', roles: ['Reviewer'], key: 'Admin' }]

  it("changes a test linked by the login's current name to the login's key, so its settings are found", async () => {
    state.rows = [{ _id: 'tc-1', role: 'Reviewer', type: 'test' }]
    expect(await testCaseRepo.linkUnlinkedToLogins('v1', renamed)).toBe(1)
    expect(state.updates).toEqual([{ filter: { _id: 'tc-1', loginId: { $exists: false } }, update: { $set: { loginId: 'login-1', role: 'Admin' } } }])
  })

  it("leaves the role alone when it already is the login's key", async () => {
    state.rows = [{ _id: 'tc-1', role: 'admin', type: 'test' }]
    await testCaseRepo.linkUnlinkedToLogins('v1', renamed)
    expect(state.updates[0]!.update).toEqual({ $set: { loginId: 'login-1' } })
  })

  it('leaves a second sign-in step alone when the login already has one', async () => {
    state.rows = [{ _id: 'fx-2', role: 'Reviewer', type: 'fixture' }]
    state.heldSignInStep = { _id: 'fx-1' }
    expect(await testCaseRepo.linkUnlinkedToLogins('v1', renamed)).toBe(0)
    expect(state.updates).toEqual([])
  })

  it("re-keys a state setup step even when the login has a sign-in step, since they never share one", async () => {
    state.rows = [{ _id: 'st-1', role: 'Reviewer', type: 'fixture', stateId: 'team:exists' }]
    state.heldSignInStep = { _id: 'fx-1' }
    expect(await testCaseRepo.linkUnlinkedToLogins('v1', renamed)).toBe(1)
    expect(state.updates[0]!.update).toEqual({ $set: { loginId: 'login-1', role: 'Admin' } })
  })
})

describe('a deleted login', () => {
  it('moves its tests to a login added again with its role', async () => {
    state.rows = [{ _id: 'tc-1', role: 'Admin', type: 'test', loginId: 'login-gone' }]
    expect(await testCaseRepo.linkUnlinkedToLogins('v1', [{ id: 'login-2', roles: ['Admin'], key: 'Admin' }])).toBe(1)
    expect(state.findFilters[0]).toMatchObject({ $or: [{ loginId: { $exists: false } }, { loginId: { $nin: ['login-2'] } }] })
    expect(state.updates).toEqual([{ filter: { _id: 'tc-1', loginId: 'login-gone' }, update: { $set: { loginId: 'login-2' } } }])
  })
})

describe('countLoginUse', () => {
  const logins = [{ id: 'login-1', roles: ['Workspace Admin'], key: 'Wrokspace Admin' }, { id: 'login-2', roles: ['Member'], key: 'Member' }]

  it('counts tests and sign-in steps per login, by link or else by role, and leaves state setup steps out', async () => {
    state.rows = [
      { role: 'Wrokspace Admin', type: 'test', loginId: 'login-1' },
      { role: 'Wrokspace Admin', type: 'test' },
      { role: 'Workspace Admin', type: 'test', loginId: 'login-gone' },
      { role: 'Wrokspace Admin', type: 'fixture', loginId: 'login-1' },
      { role: 'Wrokspace Admin', type: 'fixture', stateId: 'team:exists', loginId: 'login-1' },
      { role: 'Guest', type: 'test' },
      { role: 'Member', type: 'test', loginId: 'login-1' },
    ]
    const counts = await testCaseRepo.countLoginUse('v1', logins)
    expect(Object.fromEntries(counts)).toEqual({
      'login-1': { tests: 4, signInSteps: 1 },
      'login-2': { tests: 0, signInSteps: 0 },
    })
  })
})

describe("a person edits a test's role", () => {
  const written = { _id: 'tc-1', workspaceId: 'ws', variantId: 'v1', status: 'scripted', type: 'test', mcpSteps: [] }

  it("links the role to the matching login of the test's own variant: the login's key as the role, and its id", async () => {
    state.existing = written
    expect(await testCaseRepo.applyEdit('tc-1', 'ws', { role: 'Workspace Admin' }, { scriptSent: false })).toEqual({ rewriteScript: false })
    expect(state.updates[0]!.filter).toEqual({ _id: 'tc-1', workspaceId: 'ws' })
    expect(state.updates[0]!.update).toMatchObject({ $set: { role: 'Wrokspace Admin', loginId: 'login-1' } })
    expect(state.updates[0]!.update.$unset).toBeUndefined()
  })

  it('drops the link when the role matches no login, or is cleared', async () => {
    state.existing = written
    await testCaseRepo.applyEdit('tc-1', 'ws', { role: 'Guest' }, { scriptSent: false })
    await testCaseRepo.applyEdit('tc-1', 'ws', { role: null }, { scriptSent: false })
    expect(state.updates.map(u => u.update)).toEqual([
      expect.objectContaining({ $set: expect.objectContaining({ role: 'Guest' }), $unset: { loginId: 1 } }),
      expect.objectContaining({ $set: expect.objectContaining({ role: null }), $unset: { loginId: 1 } }),
    ])
  })

  it('saves details fields as the route always did, so a category typed on screen is kept, while a step edit is still checked', async () => {
    state.existing = written
    await testCaseRepo.applyEdit('tc-1', 'ws', { categories: ['smoke'] }, { scriptSent: false })
    expect(state.updates[0]!.update).toMatchObject({ $set: { categories: ['smoke'] } })
    expect(state.updates[0]!.options).toEqual({ runValidators: false })

    await testCaseRepo.applyEdit('tc-1', 'ws', { name: 'Rename a team' }, { scriptSent: false })
    expect(state.updates[1]!.options).toEqual({ runValidators: true })
  })

  it('changes nothing for a test outside the workspace', async () => {
    expect(await testCaseRepo.applyEdit('tc-1', 'ws', { role: 'Workspace Admin' }, { scriptSent: false })).toBeNull()
    expect(state.updates).toEqual([])
  })
})
