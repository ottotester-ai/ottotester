/**
 * Real-Mongoose integration test for linking test cases to a saved login,
 * through the paths a mock can't reach: the re-plan overwrite in
 * `upsertByName`, and a role renamed on the saved login.
 *
 * The overwrite branch reads the stored row and writes it back. A field it
 * forgets is never written and nothing errors, so `loginId` has to be set
 * or cleared explicitly there. These run against a real database.
 *
 * Skip-when-unreachable: probe Mongo at the test port (27018) at file
 * load; CI brings the container up, host-side runs without Mongo skip
 * cleanly. Mirrors the sibling role-join integration test.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/db/models/index.js', () => ({ Application: {} }))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))

const TEST_DB = 'ottotester-case-login-link-integration-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500, autoIndex: false })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

const WS = 'ws-1'
const VARIANT = 'variant-1'
const base = { workspaceId: WS, planId: 'plan-1', applicationId: 'app-1', variantId: VARIANT }

let TestCase: typeof import('@server/db/models/TestCase.js').TestCase
let TestData: typeof import('@server/db/models/TestData.js').TestData
let testCaseRepo: typeof import('../caseRepository.js').testCaseRepo
let planCopy: typeof import('../planCopy.js')

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  ;({ TestCase } = await import('@server/db/models/TestCase.js'))
  ;({ TestData } = await import('@server/db/models/TestData.js'))
  ;({ testCaseRepo } = await import('../caseRepository.js'))
  planCopy = await import('../planCopy.js')
  await TestCase.createIndexes()
})

afterAll(async () => {
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

beforeEach(async () => {
  if (!mongoReachable) return
  await TestCase.deleteMany({})
  await TestData.deleteMany({})
  // The variant, in the logins' workspace: a login record counts only in
  // its variant's own workspace.
  await mongoose.connection.db!.collection('variants').deleteMany({})
  await mongoose.connection.db!.collection('variants').insertOne({ _id: VARIANT as never, workspaceId: WS })
  // One login, its role renamed from the key it was created with.
  await TestData.create({
    _id: VARIANT,
    workspaceId: WS,
    credentials: [{ id: 'login-1', role: 'Workspace Admin', key: 'Wrokspace Admin', steps: [{ name: 'default', method: 'basic', username: 'u' }] }],
  })
})

describe.skipIf(!mongoReachable)('linking test cases to a saved login', () => {
  it("stores the login's key and id on create, when created under the login's current name", async () => {
    const tc = await testCaseRepo.create({ ...base, name: 'Rename a team', role: 'Workspace Admin' })
    expect(tc).toMatchObject({ role: 'Wrokspace Admin', loginId: 'login-1' })
  })

  it('sets the link on the re-plan overwrite, and clears it when the role matches no login', async () => {
    await testCaseRepo.create({ ...base, name: 'Rename a team', role: 'Guest' })
    expect((await testCaseRepo.findByName('plan-1', 'Rename a team'))!.loginId).toBeUndefined()

    await testCaseRepo.upsertByName({ ...base, name: 'Rename a team', role: 'Workspace Admin' })
    expect(await testCaseRepo.findByName('plan-1', 'Rename a team')).toMatchObject({ role: 'Wrokspace Admin', loginId: 'login-1' })

    await testCaseRepo.upsertByName({ ...base, name: 'Rename a team', role: 'Guest' })
    const cleared = await testCaseRepo.findByName('plan-1', 'Rename a team')
    expect(cleared).toMatchObject({ role: 'Guest' })
    expect(cleared!.loginId).toBeUndefined()
  })

  it('keeps the link when a re-plan leaves the role out', async () => {
    await testCaseRepo.create({ ...base, name: 'Rename a team', role: 'Workspace Admin' })
    await testCaseRepo.upsertByName({ ...base, name: 'Rename a team' })
    expect(await testCaseRepo.findByName('plan-1', 'Rename a team')).toMatchObject({ role: 'Wrokspace Admin', loginId: 'login-1' })
  })

  it('re-plans a state step under the current name without losing the key, and sets or clears its link', async () => {
    await testCaseRepo.create({ ...base, name: 'Set up a team', role: 'Guest', type: 'fixture', stateId: 'team:exists' })
    await testCaseRepo.upsertFixturePlanByStateId({ ...base, name: 'Set up a team', role: 'Workspace Admin', stateId: 'team:exists' })
    expect(await testCaseRepo.findFixturePlanByStateId(VARIANT, 'team:exists')).toMatchObject({ role: 'Wrokspace Admin', loginId: 'login-1' })

    await testCaseRepo.upsertFixturePlanByStateId({ ...base, name: 'Set up a team', role: 'Guest', stateId: 'team:exists' })
    const cleared = await testCaseRepo.findFixturePlanByStateId(VARIANT, 'team:exists')
    expect(cleared).toMatchObject({ role: 'Guest' })
    expect(cleared!.loginId).toBeUndefined()
  })

  it("gives a sign-in step from before links existed its login's id on re-plan", async () => {
    const { _id } = await TestCase.create({ ...base, _id: 'fx-old', name: 'Login as Wrokspace Admin', role: 'Wrokspace Admin', type: 'fixture' })
    await testCaseRepo.upsertFixturePlanByRole({ ...base, name: 'Login as Workspace Admin', role: 'Workspace Admin' })
    expect(await testCaseRepo.findById(String(_id))).toMatchObject({ role: 'Wrokspace Admin', loginId: 'login-1' })
  })

  it('links a test that matched no login once a login with its name is saved', async () => {
    const { _id } = await TestCase.create({ ...base, _id: 'tc-guest', name: 'Browse as a guest', role: 'Guest', type: 'test' })
    expect(await testCaseRepo.linkUnlinkedToLogins(VARIANT, [{ id: 'login-2', roles: ['Guest'], key: 'Guest' }])).toBe(1)
    expect(await testCaseRepo.findById(String(_id))).toMatchObject({ role: 'Guest', loginId: 'login-2' })
  })

  it("gives a test linked after a login was renamed to its role the login's key, and leaves a second sign-in step alone", async () => {
    // Saved with no matching login, then "Wrokspace Admin" was renamed to its role.
    await TestCase.create({ ...base, _id: 'tc-late', name: 'Rename a team', role: 'Workspace Admin', type: 'test' })
    await TestCase.create({ ...base, _id: 'fx-key', name: 'Login as Wrokspace Admin', role: 'Wrokspace Admin', type: 'fixture', loginId: 'login-1' })
    await TestCase.create({ ...base, _id: 'fx-late', name: 'Login as Workspace Admin', role: 'Workspace Admin', type: 'fixture' })

    const login = { id: 'login-1', roles: ['Workspace Admin'], key: 'Wrokspace Admin' }
    expect(await testCaseRepo.linkUnlinkedToLogins(VARIANT, [login])).toBe(1)
    expect(await testCaseRepo.findById('tc-late')).toMatchObject({ role: 'Wrokspace Admin', loginId: 'login-1' })
    const second = await testCaseRepo.findById('fx-late')
    expect(second).toMatchObject({ role: 'Workspace Admin' })
    expect(second!.loginId).toBeUndefined()
  })

  it('counts the tests and sign-in steps that use a login, and moves them to a login added again after a delete', async () => {
    await testCaseRepo.create({ ...base, name: 'Rename a team', role: 'Workspace Admin' })
    await testCaseRepo.create({ ...base, name: 'Login as Workspace Admin', role: 'Workspace Admin', type: 'fixture' })
    const before = [{ id: 'login-1', roles: ['Workspace Admin'], key: 'Wrokspace Admin' }]
    expect(Object.fromEntries(await testCaseRepo.countLoginUse(VARIANT, before))).toEqual({ 'login-1': { tests: 1, signInSteps: 1 } })

    // login-1 deleted, then a login added again with its role.
    const again = [{ id: 'login-2', roles: ['Wrokspace Admin'], key: 'Wrokspace Admin' }]
    expect(await testCaseRepo.linkUnlinkedToLogins(VARIANT, again)).toBe(2)
    expect(await testCaseRepo.findByName('plan-1', 'Rename a team')).toMatchObject({ role: 'Wrokspace Admin', loginId: 'login-2' })
    expect(await testCaseRepo.linkUnlinkedToLogins(VARIANT, again)).toBe(0)
  })

  it("links a plan copied into another variant to that variant's own login, not the source one", async () => {
    await mongoose.connection.db!.collection('variants').insertOne({ _id: 'variant-2' as never, workspaceId: WS })
    await TestData.create({
      _id: 'variant-2',
      workspaceId: WS,
      credentials: [{ id: 'login-9', role: 'Wrokspace Admin', key: 'Wrokspace Admin', steps: [{ name: 'default', method: 'basic', username: 'v' }] }],
    })
    await TestCase.create({ ...base, _id: 'fx-src', name: 'Login as Wrokspace Admin', role: 'Wrokspace Admin', type: 'fixture', file: 'tests/_fixtures/login.spec.ts', loginId: 'login-1' })
    await TestCase.create({ ...base, _id: 'tc-src', name: 'Rename a team', role: 'Wrokspace Admin', type: 'test', file: 'tests/teams/rename.spec.ts', dependencies: ['fx-src'], loginId: 'login-1' })

    const source = await planCopy.readPlanCases('plan-1', WS)
    await planCopy.copyPlanCases({ source, targetPlanId: 'plan-2', targetVariantId: 'variant-2', targetApplicationId: 'app-1', workspaceId: WS, expected: 2 })
    const copied = await planCopy.readPlanCases('plan-2', WS)
    expect(copied.map(r => [r.name, r.loginId]).sort()).toEqual([
      ['Login as Wrokspace Admin', 'login-9'],
      ['Rename a team', 'login-9'],
    ])
    await TestData.deleteOne({ _id: 'variant-2' })
  })

  it("gives a new test the casing of the login's existing sign-in step, so both name one session file", async () => {
    // From before keys existed: the step was stored in lower case.
    await TestCase.create({ ...base, _id: 'fx-lower', name: 'Login as Workspace Admin', role: 'wrokspace admin', type: 'fixture', loginId: 'login-1' })
    const tc = await testCaseRepo.create({ ...base, name: 'Rename a team', role: 'Workspace Admin' })
    // Both load and save `.auth/wrokspace admin.json`.
    expect(tc.role).toBe('wrokspace admin')
  })

  it("links a role a person edits to the test's own login, and drops the link when it is cleared", async () => {
    const tc = await testCaseRepo.create({ ...base, name: 'Rename a team', role: 'Guest' })
    await testCaseRepo.applyEdit(tc._id, WS, { role: 'Workspace Admin' }, { scriptSent: false })
    expect(await testCaseRepo.findById(tc._id)).toMatchObject({ role: 'Wrokspace Admin', loginId: 'login-1' })

    await testCaseRepo.applyEdit(tc._id, WS, { role: null }, { scriptSent: false })
    const cleared = await testCaseRepo.findById(tc._id)
    expect(cleared!.role).toBeFalsy()
    expect(cleared!.loginId).toBeUndefined()
  })

  it('finds the sign-in step by either the key or the current name', async () => {
    const step = await testCaseRepo.create({ ...base, name: 'Login as Workspace Admin', role: 'Workspace Admin', type: 'fixture' })
    expect((await testCaseRepo.findFixturePlanByRole(VARIANT, 'Wrokspace Admin'))?._id).toBe(step._id)
    expect((await testCaseRepo.findFixturePlanByRole(VARIANT, 'workspace admin'))?._id).toBe(step._id)
  })
})
