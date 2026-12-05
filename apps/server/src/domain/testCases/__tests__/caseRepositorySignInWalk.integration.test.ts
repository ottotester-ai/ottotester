/**
 * Real-Mongoose round-trip for the saved login (`signInWalk`).
 *
 * **Why real Mongo, not a mock.** The value here is that the
 * captured login actually PERSISTS through the schema and reads back
 * intact — that's a schema concern (sub-document shape, `default:
 * undefined`), and only a real Mongoose round-trip proves it. A mocked
 * model would pass even if the field were missing from the schema.
 *
 * **Skip-when-unreachable.** Same pattern as the other integration tests
 * here: probe Mongo on the dev port (27018) at load, skip if absent. CI
 * brings up the container; host runs without Mongo skip cleanly.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ISignInWalk } from '@server/db/models/TestCase.js'

const TEST_DB = 'ottotester-signin-walk-integration-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

beforeAll(async () => {
  if (mongoReachable) await mongoose.connection.db!.dropDatabase()
})

afterAll(async () => {
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

beforeEach(async () => {
  if (mongoReachable) await mongoose.connection.db!.collection('testcases').deleteMany({})
})

const WALK: ISignInWalk = {
  loginUrl: 'https://app.example/login',
  reachedUrl: 'https://app.example/dashboard',
  steps: [
    { selectors: { username: '#u', password: '#p' }, submit: '#go' },
    { selectors: { totp: '#code' }, submit: '#verify' },
  ],
}

function baseInput(over: Record<string, unknown> = {}) {
  return {
    workspaceId: 'ws-1', planId: 'plan-1', applicationId: 'app-1', variantId: 'var-1',
    role: 'Admin', name: 'Login as Admin', type: 'fixture' as const,
    ...over,
  }
}

describe.skipIf(!mongoReachable)('caseRepo signInWalk persistence', () => {
  it('setSignInWalkByRole attaches a multi-step walk to an existing fixture → reads back identical', async () => {
    const { testCaseRepo } = await import('../caseRepository.js')
    const created = await testCaseRepo.upsertFixturePlanByRole(baseInput())
    expect(created.signInWalk).toBeUndefined()

    const matched = await testCaseRepo.setSignInWalkByRole('var-1', 'Admin', WALK)
    expect(matched).toBe(true)
    const reread = await testCaseRepo.findById(created._id)
    expect(reread?.signInWalk).toEqual(WALK)
  })

  it('attaches to a PRE-EXISTING fixture not re-emitted this run', async () => {
    // The bug: a helper that already exists and isn't re-emitted in the plan
    // never got its captured walk. The setter attaches by role regardless of
    // whether the upsert pass touched the row this run.
    const { testCaseRepo } = await import('../caseRepository.js')
    await testCaseRepo.upsertFixturePlanByRole(baseInput({ status: 'scripted' }))
    // ...a later run captures the walk but does NOT upsert the fixture again:
    const matched = await testCaseRepo.setSignInWalkByRole('var-1', 'Admin', WALK)
    expect(matched).toBe(true)
    const plan = await testCaseRepo.findFixturePlanByRole('var-1', 'Admin')
    expect(plan?.signInWalk).toEqual(WALK)
  })

  it('returns false and writes nothing when no fixture exists for the role', async () => {
    const { testCaseRepo } = await import('../caseRepository.js')
    const matched = await testCaseRepo.setSignInWalkByRole('var-1', 'Nonexistent', WALK)
    expect(matched).toBe(false)
  })

  it('does NOT attach a walk to a curated fixture (sourceLibraryId set)', async () => {
    // signInWalk (hand-walked) and sourceLibraryId (curated) are mutually
    // exclusive: the setter skips curated rows.
    const { testCaseRepo } = await import('../caseRepository.js')
    await testCaseRepo.upsertFixturePlanByRole(baseInput({ sourceLibraryId: 'loginGov', status: 'scripted' }))
    const matched = await testCaseRepo.setSignInWalkByRole('var-1', 'Admin', WALK)
    expect(matched).toBe(false)
    const plan = await testCaseRepo.findFixturePlanByRole('var-1', 'Admin')
    expect(plan?.signInWalk).toBeUndefined()
  })

  it('a re-plan upsert does not clobber a walk attached by the setter', async () => {
    const { testCaseRepo } = await import('../caseRepository.js')
    const created = await testCaseRepo.upsertFixturePlanByRole(baseInput())
    await testCaseRepo.setSignInWalkByRole('var-1', 'Admin', WALK)
    // A later re-plan upsert (no signInWalk concept in the input anymore):
    await testCaseRepo.upsertFixturePlanByRole(baseInput({ name: 'Login as Admin (re-planned)' }))
    const reread = await testCaseRepo.findById(created._id)
    expect(reread?.signInWalk).toEqual(WALK)
  })

  it('upsert curating an existing fixture clears a previously attached walk', async () => {
    const { testCaseRepo } = await import('../caseRepository.js')
    const created = await testCaseRepo.upsertFixturePlanByRole(baseInput())
    await testCaseRepo.setSignInWalkByRole('var-1', 'Admin', WALK)
    expect((await testCaseRepo.findById(created._id))?.signInWalk).toEqual(WALK)
    // Curated copy path sets sourceLibraryId → the upsert $unsets the walk.
    await testCaseRepo.upsertFixturePlanByRole(baseInput({ sourceLibraryId: 'loginGov', status: 'scripted' }))
    const reread = await testCaseRepo.findById(created._id)
    expect(reread?.signInWalk).toBeUndefined()
    expect(reread?.sourceLibraryId).toBe('loginGov')
  })
})
