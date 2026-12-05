/**
 * The conditional stale write for a recorded sign-in path, against
 * REAL Mongoose.
 *
 * This is a compare-and-set: the update must land only while the stored
 * recording is still the one that failed. That guarantee lives entirely in the
 * query document, so a mocked model would happily report success and prove
 * nothing — which is not hypothetical. A sibling guard in the credentials
 * repository looked correct for months, was covered only by a mocked test, and
 * turned out to match unconditionally.
 *
 * The race it prevents:
 *
 *     run A starts with v1  →  a planning run captures v2
 *     →  run A finishes and reports v1 failed
 *
 * An unconditional write would mark v2 stale, and v2 has never been tried.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { TestCase } from '@server/db/models/TestCase.js'
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'
import type { RecordedSignInNavigation } from '@server/types/index.js'

const TEST_DB = 'ottotester-signin-nav-stale-integration'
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
  console.warn(`[markSignInNavigationStale] Mongo not reachable at ${TEST_URI} — skipping`)
}

const VARIANT = 'v-1913'
const ROLE = 'Grantee' // deliberately cased differently from the lookups below

function navigation(recordingId: string): RecordedSignInNavigation {
  return {
    recordingId,
    startUrl: 'https://app.example.gov/',
    steps: [{ action: 'click', locator: { type: 'role', role: 'link', name: 'Sign in' } }],
    providerKey: 'loginGov',
    capturedAt: new Date(),
    schemaVersion: 1,
  }
}

async function seed(recordingId: string): Promise<void> {
  await TestCase.deleteMany({})
  await TestCase.create({
    _id: 'tc-1',
    workspaceId: 'ws-1',
    planId: 'plan-1',
    applicationId: 'app-1',
    variantId: VARIANT,
    name: 'Login as grantee',
    type: 'fixture',
    role: ROLE,
    signInNavigation: navigation(recordingId),
  })
}

const readNav = async () =>
  (await TestCase.findById('tc-1').lean<{ signInNavigation?: RecordedSignInNavigation }>())?.signInNavigation

describe.skipIf(!mongoReachable)('markSignInNavigationStaleById', () => {
  beforeAll(async () => { await mongoose.connection.db!.dropDatabase() })
  afterAll(async () => { try { await mongoose.disconnect() } catch { /* ignore */ } })
  beforeEach(async () => { await seed('rec-v1') })

  it('marks the recording stale when the report names the stored recording', async () => {
    expect(await testCaseRepo.markSignInNavigationStaleById(VARIANT, ROLE, 'rec-v1')).toBe(true)
    expect((await readNav())?.staleAt).toBeInstanceOf(Date)
  })

  it('does NOT mark a newer recording stale when a late report names the old one', async () => {
    // v2 captured while the run was still going.
    await testCaseRepo.setSignInNavigationByRole(VARIANT, ROLE, navigation('rec-v2'))

    expect(await testCaseRepo.markSignInNavigationStaleById(VARIANT, ROLE, 'rec-v1')).toBe(false)

    const nav = await readNav()
    expect(nav?.recordingId).toBe('rec-v2')
    expect(nav?.staleAt).toBeUndefined()
  })

  it('is harmless when the same failure is reported twice', async () => {
    expect(await testCaseRepo.markSignInNavigationStaleById(VARIANT, ROLE, 'rec-v1')).toBe(true)
    const first = (await readNav())?.staleAt
    expect(await testCaseRepo.markSignInNavigationStaleById(VARIANT, ROLE, 'rec-v1')).toBe(true)
    // Still stale; a duplicate report cannot do damage.
    expect((await readNav())?.staleAt).toBeInstanceOf(Date)
    expect(first).toBeInstanceOf(Date)
  })

  it('matches the role case-insensitively, like every other fixture lookup', async () => {
    expect(await testCaseRepo.markSignInNavigationStaleById(VARIANT, 'grantee', 'rec-v1')).toBe(true)
    expect((await readNav())?.staleAt).toBeInstanceOf(Date)
  })

  it('re-capturing clears the stale mark', async () => {
    await testCaseRepo.markSignInNavigationStaleById(VARIANT, ROLE, 'rec-v1')
    await testCaseRepo.setSignInNavigationByRole(VARIANT, ROLE, navigation('rec-v3'))
    const nav = await readNav()
    expect(nav?.recordingId).toBe('rec-v3')
    expect(nav?.staleAt).toBeUndefined()
  })

  it('reports false for an unknown recording, an unknown role, or a blank id', async () => {
    expect(await testCaseRepo.markSignInNavigationStaleById(VARIANT, ROLE, 'rec-nope')).toBe(false)
    expect(await testCaseRepo.markSignInNavigationStaleById(VARIANT, 'nobody', 'rec-v1')).toBe(false)
    expect(await testCaseRepo.markSignInNavigationStaleById(VARIANT, ROLE, '')).toBe(false)
    expect((await readNav())?.staleAt).toBeUndefined()
  })
})
