/**
 * Real-Mongoose integration test for deleting a test other tests need
 * (ADR 0041): the delete's notes and blocks, the planner save's relink,
 * and the saved Requires the plan check reads.
 *
 * The chain used throughout: "Create an employee" provides
 * `employee:active`; "Terminate an employee" links to it; "Rehire an
 * employee" needs it through "Make the employee eligible", which provides
 * `employee:eligible` and links to "Create an employee".
 *
 * These run against a real database because the delete and the relink
 * are updates with array operators and filters a mock can't check.
 * Skip-when-unreachable: probe Mongo at the test port (27018) at file
 * load; CI brings the container up, host-side runs without Mongo skip.
 * Mirrors `relinkSignInDependencies.integration.test.ts`.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The git cleanup after a delete is not exercised here, so stub it. The
// models stay REAL.
vi.mock('@server/db/models/index.js', () => ({ Application: {} }))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))

const TEST_DB = 'ottotester-deleted-prerequisites-integration-test'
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
const APP = 'app-1'
const VARIANT = 'variant-1'

let TestCase: typeof import('@server/db/models/TestCase.js').TestCase
let testCaseRepo: typeof import('../caseRepository.js').testCaseRepo
let prerequisiteDeletedReason: typeof import('../caseRepository.js').prerequisiteDeletedReason
let copyPlanCases: typeof import('../planCopy.js').copyPlanCases
let readPlanCases: typeof import('../planCopy.js').readPlanCases
let assertCopyable: typeof import('../planCopy.js').assertCopyable

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  ;({ TestCase } = await import('@server/db/models/TestCase.js'))
  ;({ testCaseRepo, prerequisiteDeletedReason } = await import('../caseRepository.js'))
  ;({ copyPlanCases, readPlanCases, assertCopyable } = await import('../planCopy.js'))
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
})

const inPlan = (planId: string) => ({ workspaceId: WS, planId, applicationId: APP, variantId: VARIANT })

function add(name: string, opts: { stateId?: string; dependencies?: string[]; planId?: string } = {}) {
  return testCaseRepo.create({ ...inPlan(opts.planId ?? 'plan-1'), name, stateId: opts.stateId, dependencies: opts.dependencies ?? [] })
}

/** The chain described in the file header. */
async function chain() {
  const create = await add('Create an employee', { stateId: 'employee:active' })
  const terminate = await add('Terminate an employee', { dependencies: [create._id] })
  const eligible = await add('Make the employee eligible', { stateId: 'employee:eligible', dependencies: [create._id] })
  const rehire = await add('Rehire an employee', { dependencies: [eligible._id] })
  const search = await add('Search the employee list')
  return { create, terminate, eligible, rehire, search }
}

const read = async (id: string) => (await testCaseRepo.findById(id))!
const REASON = () => prerequisiteDeletedReason([{ stateId: 'employee:active', name: 'Create an employee' }])

describe.skipIf(!mongoReachable)('findTestsNeeding', () => {
  it('finds every test that needs it, directly first', async () => {
    const { create, terminate, eligible, rehire } = await chain()
    const needing = await testCaseRepo.findTestsNeeding(VARIANT, [create._id])
    // The two that link to it first, then the one that needs it through another.
    expect(needing.slice(0, 2).map(t => t.name).sort()).toEqual(['Make the employee eligible', 'Terminate an employee'])
    expect(needing[2].name).toBe('Rehire an employee')
    expect(needing.map(t => t._id).sort()).toEqual([terminate._id, eligible._id, rehire._id].sort())
  })

  it('finds nothing for a test nothing needs', async () => {
    const { search } = await chain()
    expect(await testCaseRepo.findTestsNeeding(VARIANT, [search._id])).toEqual([])
  })
})

describe.skipIf(!mongoReachable)('deleting a test other tests need', () => {
  it('turns the dead links into notes and blocks every test that needs it, with the plain reason', async () => {
    const { create, terminate, eligible, rehire, search } = await chain()
    await testCaseRepo.deleteById(create._id)

    const t = await read(terminate._id)
    expect(t.dependencies).toEqual([])
    expect(t.deletedPrerequisites).toEqual([{ stateId: 'employee:active', name: 'Create an employee' }])
    expect(t).toMatchObject({ status: 'blocked', blockedKind: 'prerequisite', blockedReason: REASON() })
    expect(REASON()).toBe('This test needs "Create an employee" to run first, and that test was deleted. It won\'t run until another test sets up an active employee. Create Tests can plan one.')
    // Through another test: its own links are live, and it is blocked too.
    expect((await read(eligible._id)).deletedPrerequisites).toHaveLength(1)
    const r = await read(rehire._id)
    expect(r.dependencies).toEqual([eligible._id])
    expect(r.deletedPrerequisites ?? []).toEqual([])
    expect(r).toMatchObject({ status: 'blocked', blockedKind: 'prerequisite', blockedReason: REASON() })
    // A test nothing links it to is untouched.
    expect((await read(search._id)).status).toBe('planned')
  })

  it('keeps a block a test already has, and still leaves the note', async () => {
    const { create, terminate } = await chain()
    await testCaseRepo.markBlocked(terminate._id, 'Sign-in details are missing.', 'sign-in')
    await testCaseRepo.deleteById(create._id)

    const t = await read(terminate._id)
    expect(t).toMatchObject({ status: 'blocked', blockedKind: 'sign-in', blockedReason: 'Sign-in details are missing.' })
    expect(t.deletedPrerequisites).toHaveLength(1)
  })

  it('changes nothing for a deleted test with no label', async () => {
    const { search, terminate } = await chain()
    await testCaseRepo.deleteById(search._id)
    expect((await read(terminate._id)).status).toBe('planned')
  })

  it('blocks a test in another plan when the plan holding what it needs is deleted', async () => {
    const create = await add('Create an employee', { stateId: 'employee:active', planId: 'plan-gone' })
    const terminate = await add('Terminate an employee', { dependencies: [create._id], planId: 'plan-kept' })
    await testCaseRepo.deleteByPlan('plan-gone')

    expect(await read(terminate._id)).toMatchObject({
      status: 'blocked',
      blockedKind: 'prerequisite',
      deletedPrerequisites: [{ stateId: 'employee:active', name: 'Create an employee' }],
    })
  })
})

describe.skipIf(!mongoReachable)('relinkDeletedPrerequisites', () => {
  it('links the tests to a new test with the label and unblocks the whole chain', async () => {
    const { create, terminate, eligible, rehire } = await chain()
    await testCaseRepo.deleteById(create._id)
    const replacement = await add('Add an active employee', { stateId: 'employee:active' })

    const res = await testCaseRepo.relinkDeletedPrerequisites(VARIANT)

    expect(res.relinked.sort()).toEqual([terminate._id, eligible._id].sort())
    expect(res.unblocked.sort()).toEqual([terminate._id, eligible._id, rehire._id].sort())
    const t = await read(terminate._id)
    expect(t.dependencies).toEqual([replacement._id])
    expect(t.deletedPrerequisites).toBeUndefined()
    expect(t.status).toBe('planned')
    expect(t.blockedKind).toBeUndefined()
    expect((await read(rehire._id)).status).toBe('planned')
  })

  it('names every deleted test a test needs, and after a relink only the ones still missing', async () => {
    const create = await add('Create an employee', { stateId: 'employee:active' })
    const team = await add('Create a team', { stateId: 'team:exists' })
    const assign = await add('Assign an employee to a team', { dependencies: [create._id, team._id] })
    const createNote = { stateId: 'employee:active', name: 'Create an employee' }
    const teamNote = { stateId: 'team:exists', name: 'Create a team' }
    await testCaseRepo.deleteById(create._id)
    expect((await read(assign._id)).blockedReason).toBe(prerequisiteDeletedReason([createNote]))
    // The second delete adds to the reason of a test already blocked for the first.
    await testCaseRepo.deleteById(team._id)
    expect((await read(assign._id)).blockedReason).toBe(prerequisiteDeletedReason([createNote, teamNote]))
    await add('Add an active employee', { stateId: 'employee:active' })

    const res = await testCaseRepo.relinkDeletedPrerequisites(VARIANT)

    expect(res).toEqual({ relinked: [assign._id], unblocked: [] })
    expect(await read(assign._id)).toMatchObject({
      status: 'blocked',
      blockedKind: 'prerequisite',
      deletedPrerequisites: [teamNote],
      blockedReason: prerequisiteDeletedReason([teamNote]),
    })
  })

  it('leaves a sign-in block in place, though the link comes back', async () => {
    const { create, terminate } = await chain()
    await testCaseRepo.markBlocked(terminate._id, 'Sign-in details are missing.', 'sign-in')
    await testCaseRepo.deleteById(create._id)
    const replacement = await add('Add an active employee', { stateId: 'employee:active' })

    await testCaseRepo.relinkDeletedPrerequisites(VARIANT)

    const t = await read(terminate._id)
    expect(t.dependencies).toEqual([replacement._id])
    expect(t).toMatchObject({ status: 'blocked', blockedKind: 'sign-in' })
  })

  it('keeps the note when the new test needs the noted one, which would close a loop', async () => {
    const { create, eligible } = await chain()
    await testCaseRepo.deleteById(create._id)
    // Provides what was deleted, but itself needs "Make the employee eligible".
    await add('Add an active employee', { stateId: 'employee:active', dependencies: [eligible._id] })

    const res = await testCaseRepo.relinkDeletedPrerequisites(VARIANT)

    expect(res.relinked).not.toContain(eligible._id)
    expect((await read(eligible._id)).deletedPrerequisites).toHaveLength(1)
  })
})

describe.skipIf(!mongoReachable)('relinkDeletedPrerequisites across two notes at once', () => {
  it('sees the first relink when it checks the second, so two relinks never close a loop between them', async () => {
    // A needed "employee:active" and B needed "team:exists"; both providers
    // were deleted. The replacements each need the other test: X needs B,
    // Y needs A. Relinking both would make A -> X -> B -> Y -> A.
    const create = await add('Create an employee', { stateId: 'employee:active' })
    const team = await add('Create a team', { stateId: 'team:exists' })
    const a = await add('Assign a manager', { stateId: 'manager:assigned', dependencies: [create._id] })
    const b = await add('Rename a team', { stateId: 'team:renamed', dependencies: [team._id] })
    await testCaseRepo.deleteById(create._id)
    await testCaseRepo.deleteById(team._id)
    await add('Add an active employee', { stateId: 'employee:active', dependencies: [b._id] })
    await add('Add a team', { stateId: 'team:exists', dependencies: [a._id] })

    const res = await testCaseRepo.relinkDeletedPrerequisites(VARIANT)

    // Exactly one of the two is relinked; the other keeps its note.
    expect(res.relinked).toHaveLength(1)
    const notes = [(await read(a._id)).deletedPrerequisites ?? [], (await read(b._id)).deletedPrerequisites ?? []]
    expect(notes.filter(n => n.length > 0)).toHaveLength(1)
  })
})

describe.skipIf(!mongoReachable)('one rule for a test with an open note', () => {
  it('finds every test it cuts off, whatever its block says', async () => {
    const { create, terminate, eligible, rehire, search } = await chain()
    await testCaseRepo.markBlocked(rehire._id, 'Sign-in details are missing.', 'sign-in')
    await testCaseRepo.deleteById(create._id)

    const cutOff = await testCaseRepo.findDeletedPrerequisitesFor(VARIANT, [terminate._id, eligible._id, rehire._id, search._id])
    expect([...cutOff.keys()].sort()).toEqual([terminate._id, eligible._id, rehire._id].sort())
  })

  it('doesn\'t let a kind left on a test that is no longer blocked hold it', async () => {
    const t = await add('Terminate an employee')
    // A run reset the test to planned and left the kind behind.
    await TestCase.updateOne({ _id: t._id }, { $set: { status: 'planned', blockedKind: 'prerequisite', blockedReason: 'old' } })

    await testCaseRepo.markBlocked(t._id, 'Sign-in details are missing.', 'sign-in')
    expect(await read(t._id)).toMatchObject({ status: 'blocked', blockedKind: 'sign-in' })

    // With no notes, the sync clears a kind left like that.
    await TestCase.updateOne({ _id: t._id }, { $set: { status: 'planned', blockedKind: 'prerequisite' } })
    await testCaseRepo.syncDeletedPrerequisiteBlocks(VARIANT, [t._id])
    expect((await read(t._id)).blockedKind).toBeUndefined()
  })

  it('writes nothing when a block is already right, keeping its blocked-at time', async () => {
    const { create, terminate } = await chain()
    await testCaseRepo.deleteById(create._id)
    const before = (await read(terminate._id)).blockedAt

    await testCaseRepo.syncDeletedPrerequisiteBlocks(VARIANT, [terminate._id])

    expect((await read(terminate._id)).blockedAt).toEqual(before)
  })

  it('answers a variant with no notes without finding any', async () => {
    const { terminate, search } = await chain()
    expect((await testCaseRepo.findDeletedPrerequisitesFor(VARIANT, [terminate._id, search._id])).size).toBe(0)
  })

  it('blocks it again after a sign-in block is cleared', async () => {
    const { create, terminate } = await chain()
    await testCaseRepo.markBlocked(terminate._id, 'Sign-in details are missing.', 'sign-in')
    await testCaseRepo.deleteById(create._id)
    // "Try again" finds signing in works and clears the sign-in block.
    await testCaseRepo.clearBlock(terminate._id)
    await testCaseRepo.syncDeletedPrerequisiteBlocks(VARIANT, [terminate._id])

    expect(await read(terminate._id)).toMatchObject({ status: 'blocked', blockedKind: 'prerequisite', blockedReason: REASON() })
  })

  it('carries the block into a copy of the plan', async () => {
    // A plan that can be copied holds no test with a label, so the test that
    // set the employee up was in another plan.
    const create = await add('Create an employee', { stateId: 'employee:active', planId: 'plan-setup' })
    const terminate = await testCaseRepo.create({ ...inPlan('plan-1'), name: 'Terminate an employee', file: 'tests/terminate.spec.ts', dependencies: [create._id] })
    await testCaseRepo.create({ ...inPlan('plan-1'), name: 'Search the employee list', file: 'tests/search.spec.ts' })
    // A plan carries its sign-in step, and a copy refuses one without it.
    await testCaseRepo.create({ ...inPlan('plan-1'), name: 'Sign in as Admin', type: 'fixture', role: 'Admin', file: 'tests/_fixtures/admin.spec.ts' })
    await testCaseRepo.deleteById(create._id)
    const source = await readPlanCases('plan-1', WS)
    // The copy route's own check passes: the dead link went with the delete.
    assertCopyable(source, source.length)
    await copyPlanCases({ source, targetPlanId: 'plan-copy', targetVariantId: 'variant-2', targetApplicationId: APP, workspaceId: WS, expected: source.length })

    const copies = await TestCase.find({ planId: 'plan-copy' }).lean()
    const copyOf = (name: string) => copies.find(c => c.name === name)!
    expect(copyOf('Terminate an employee')).toMatchObject({ status: 'blocked', blockedKind: 'prerequisite', blockedReason: REASON() })
    expect(copyOf('Search the employee list').status).toBe('planned')
    expect((await read(terminate._id)).variantId).toBe(VARIANT)
  })

  it('blocks a test a plan saves that needs a cut-off test, at the relink', async () => {
    // "Make the employee eligible" lost its prerequisite and has a note. A
    // plan-only run then saves a new test that needs it.
    const { create, eligible } = await chain()
    await testCaseRepo.deleteById(create._id)
    const fresh = await add('Promote an eligible employee', { dependencies: [eligible._id] })
    expect((await read(fresh._id)).status).toBe('planned')

    await testCaseRepo.relinkDeletedPrerequisites(VARIANT)

    expect(await read(fresh._id)).toMatchObject({ status: 'blocked', blockedKind: 'prerequisite', blockedReason: REASON() })
  })

  it('never lets a sign-in block replace it', async () => {
    const { create, terminate } = await chain()
    await testCaseRepo.deleteById(create._id)
    await testCaseRepo.markBlocked(terminate._id, 'Sign-in details are missing.', 'sign-in')

    expect(await read(terminate._id)).toMatchObject({ blockedKind: 'prerequisite', blockedReason: REASON() })
  })

  it('drops notes for labels a re-planned test no longer requires', async () => {
    const create = await add('Create an employee', { stateId: 'employee:active' })
    const team = await add('Create a team', { stateId: 'team:exists' })
    const assign = await add('Assign an employee to a team', { dependencies: [create._id, team._id] })
    await testCaseRepo.deleteById(create._id)
    await testCaseRepo.deleteById(team._id)

    await testCaseRepo.keepDeletedPrerequisites(assign._id, ['team:exists'])

    expect((await read(assign._id)).deletedPrerequisites).toEqual([{ stateId: 'team:exists', name: 'Create a team' }])
  })
})

describe.skipIf(!mongoReachable)('findProvidersForVariant', () => {
  it('gives the labels a saved provider still needs from deleted tests', async () => {
    const { create } = await chain()
    await testCaseRepo.deleteById(create._id)
    const providers = await testCaseRepo.findProvidersForVariant(VARIANT)
    expect(providers.find(p => p.stateId === 'employee:eligible')).toMatchObject({ requires: [], unlinkedRequires: ['employee:active'] })
  })
})
