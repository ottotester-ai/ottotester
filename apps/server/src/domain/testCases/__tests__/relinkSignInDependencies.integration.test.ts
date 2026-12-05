/**
 * Real-Mongoose integration test for re-pointing tests at their role's
 * current sign-in step.
 *
 * A test reaches its sign-in step through `dependencies`, which also holds
 * its state setup steps. When a sign-in step is deleted its id stays in
 * that list, and nothing records what kind of step it was. So the repair
 * may touch only provable cases, and must never change a live link. These
 * run against a real database because the repair reads live rows by id
 * and matches roles through the collation index, neither of which a mock
 * can stand in for.
 *
 * Skip-when-unreachable: probe Mongo at the test port (27018) at file
 * load; CI brings the container up, host-side runs without Mongo skip
 * cleanly. Mirrors the sibling role-join integration test.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// caseRepository pulls in the git canonical-sync + models index; neither is
// exercised by the repair, so stub them. TestCase stays REAL.
vi.mock('@server/db/models/index.js', () => ({ Application: {} }))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))

const TEST_DB = 'ottotester-relink-sign-in-integration-test'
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
const PLAN = 'plan-1'
const VARIANT = 'variant-1'

let TestCase: typeof import('@server/db/models/TestCase.js').TestCase
let testCaseRepo: typeof import('../caseRepository.js').testCaseRepo

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  ;({ TestCase } = await import('@server/db/models/TestCase.js'))
  ;({ testCaseRepo } = await import('../caseRepository.js'))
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

const base = { workspaceId: WS, planId: PLAN, applicationId: APP, variantId: VARIANT }

function signInStep(role: string) {
  return testCaseRepo.create({ ...base, name: `Login as ${role}`, role, type: 'fixture', file: `tests/_fixtures/${role}.spec.ts` })
}
function stateStep(role: string, stateId: string) {
  return testCaseRepo.create({ ...base, name: `Set up ${stateId}`, role, stateId, type: 'fixture', file: `tests/_fixtures/${stateId.replace(':', '-')}.spec.ts` })
}
function regularTest(name: string, role: string | undefined, dependencies: string[]) {
  return testCaseRepo.create({ ...base, name, role, dependencies })
}
async function linksOf(id: string): Promise<string[]> {
  return (await testCaseRepo.findById(id))!.dependencies ?? []
}

describe.skipIf(!mongoReachable)('relinkSignInDependencies', () => {
  it('replaces the one dead link of a test with no live sign-in link, keeping its live state step', async () => {
    const signIn = await signInStep('Workspace Admin')
    const state = await stateStep('Workspace Admin', 'team:exists')
    const t = await regularTest('Rename a team', 'workspace admin', ['gone-sign-in', state._id])

    expect(await testCaseRepo.relinkSignInDependencies(VARIANT)).toEqual([t._id])
    expect(await linksOf(t._id)).toEqual([signIn._id, state._id])
  })

  it('adds the sign-in step to a test with a role and no links at all', async () => {
    const signIn = await signInStep('Workspace Admin')
    const t = await regularTest('Open settings', 'Workspace Admin', [])

    expect(await testCaseRepo.relinkSignInDependencies(VARIANT)).toEqual([t._id])
    expect(await linksOf(t._id)).toEqual([signIn._id])
  })

  it('leaves a test whose links are all live exactly as it is', async () => {
    const signIn = await signInStep('Workspace Admin')
    const state = await stateStep('Workspace Admin', 'team:exists')
    const t = await regularTest('Rename a team', 'Workspace Admin', [signIn._id, state._id])

    expect(await testCaseRepo.relinkSignInDependencies(VARIANT)).toEqual([])
    expect(await linksOf(t._id)).toEqual([signIn._id, state._id])
  })

  it('leaves a test with a live sign-in link and a dead state link alone', async () => {
    const signIn = await signInStep('Workspace Admin')
    const t = await regularTest('Rename a team', 'Workspace Admin', [signIn._id, 'gone-state'])

    expect(await testCaseRepo.relinkSignInDependencies(VARIANT)).toEqual([])
    expect(await linksOf(t._id)).toEqual([signIn._id, 'gone-state'])
  })

  it('leaves a test with two dead links alone, since which was the sign-in step cannot be told', async () => {
    await signInStep('Workspace Admin')
    const t = await regularTest('Rename a team', 'Workspace Admin', ['gone-a', 'gone-b'])

    expect(await testCaseRepo.relinkSignInDependencies(VARIANT)).toEqual([])
    expect(await linksOf(t._id)).toEqual(['gone-a', 'gone-b'])
  })

  it('changes nothing when the role has no sign-in step', async () => {
    await stateStep('Workspace Admin', 'team:exists')
    const t = await regularTest('Rename a team', 'Workspace Admin', ['gone-sign-in'])

    expect(await testCaseRepo.relinkSignInDependencies(VARIANT)).toEqual([])
    expect(await linksOf(t._id)).toEqual(['gone-sign-in'])
  })

  it('ignores tests with no role, and other variants', async () => {
    await signInStep('Workspace Admin')
    const noRole = await regularTest('Read the home page', undefined, ['gone'])
    const other = await testCaseRepo.create({ ...base, variantId: 'variant-2', name: 'Elsewhere', role: 'Workspace Admin', dependencies: ['gone'] })

    expect(await testCaseRepo.relinkSignInDependencies(VARIANT)).toEqual([])
    expect(await linksOf(noRole._id)).toEqual(['gone'])
    expect(await linksOf(other._id)).toEqual(['gone'])
  })
})
