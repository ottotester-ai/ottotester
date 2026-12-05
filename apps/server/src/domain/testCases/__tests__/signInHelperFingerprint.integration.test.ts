/**
 * The sign-in-helper fingerprint and the "newer version available"
 * advisory, against REAL Mongoose.
 *
 * Two things a mocked model would not prove:
 *   1. The fingerprint is written on BOTH the insert branch (first copy via
 *      `create`) AND the upsert branch (a re-copy). A field set only on
 *      insert would go stale on every later re-copy — the exact tripwire the
 *      repo's separate `create` / `$set` enumerations invite.
 *   2. A re-materialize CLEARS the advisory ($unset), so an upgraded copy is
 *      never left saying "a newer version is available."
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { TestCase } from '@server/db/models/TestCase.js'
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'

const TEST_DB = 'ottotester-signin-helper-fp-integration'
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
if (!mongoReachable) {
  // eslint-disable-next-line no-console
  console.warn(`[signInHelperFingerprint.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

const VARIANT = 'var-1941'
const ROLE = 'Applicant'
const base = {
  workspaceId: 'ws-1',
  planId: 'plan-1',
  applicationId: 'app-1',
  variantId: VARIANT,
  name: 'Login as Applicant via Login.gov',
  role: ROLE,
  type: 'fixture' as const,
  sourceLibraryId: 'loginGov',
  file: 'tests/_fixtures/applicant.spec.ts',
}

describe.skipIf(!mongoReachable)('signInHelper fingerprint + advisory round-trip', () => {
  beforeEach(async () => { await TestCase.deleteMany({}) })
  afterAll(async () => { if (mongoReachable) await mongoose.disconnect() })

  it('saves the fingerprint on the INSERT branch (first copy)', async () => {
    await testCaseRepo.upsertFixturePlanByRole({ ...base, sourceLibraryVersion: 15, signInHelperFingerprint: 'fp-v15' })
    const tc = await testCaseRepo.findFixturePlanByRole(VARIANT, ROLE)
    expect(tc?.signInHelperFingerprint).toBe('fp-v15')
    expect(tc?.sourceLibraryVersion).toBe(15)
  })

  it('updates the fingerprint on the UPSERT branch (re-copy) — not left stale from insert', async () => {
    await testCaseRepo.upsertFixturePlanByRole({ ...base, sourceLibraryVersion: 15, signInHelperFingerprint: 'fp-v15' })
    await testCaseRepo.upsertFixturePlanByRole({ ...base, sourceLibraryVersion: 16, signInHelperFingerprint: 'fp-v16' })
    const tc = await testCaseRepo.findFixturePlanByRole(VARIANT, ROLE)
    expect(tc?.signInHelperFingerprint).toBe('fp-v16')
    expect(tc?.sourceLibraryVersion).toBe(16)
  })

  it('clears the advisory when the copy is (re-)materialized', async () => {
    await testCaseRepo.upsertFixturePlanByRole({ ...base, sourceLibraryVersion: 15, signInHelperFingerprint: 'fp-v15' })
    const before = await testCaseRepo.findFixturePlanByRole(VARIANT, ROLE)
    await testCaseRepo.setSignInHelperUpgradeAvailable(before!._id, 16)
    expect((await testCaseRepo.findFixturePlanByRole(VARIANT, ROLE))?.signInHelperUpgradeAvailable).toBe(16)

    await testCaseRepo.upsertFixturePlanByRole({ ...base, sourceLibraryVersion: 16, signInHelperFingerprint: 'fp-v16' })
    const after = await testCaseRepo.findFixturePlanByRole(VARIANT, ROLE)
    expect(after?.signInHelperUpgradeAvailable).toBeUndefined()
  })
})
