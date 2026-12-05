/**
 * Stamping the post-sign-in landing URL onto a recorded sign-in path,
 * against REAL Mongoose.
 *
 * The write is conditional — it lands ONLY on an existing recording and never
 * creates one — and that guarantee lives entirely in the query document, so a
 * mocked model would report success and prove nothing (a trap that has
 * bitten this repo before). It also exercises the new optional
 * `landingUrl` schema field, so a real schema is the only thing that can
 * confirm the value round-trips.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { TestCase } from '@server/db/models/TestCase.js'
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'
import type { RecordedSignInNavigation } from '@server/types/index.js'

const TEST_DB = 'ottotester-signin-nav-landing-integration'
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
  console.warn(`[setSignInNavigationLandingUrl] Mongo not reachable at ${TEST_URI} — skipping`)
}

const VARIANT = 'v-1916'
const ROLE = 'Grantee' // deliberately cased differently from the lookups below
const LANDING = 'https://app.example.gov/dashboard'

function navigation(): RecordedSignInNavigation {
  return {
    recordingId: 'rec-1',
    startUrl: 'https://app.example.gov/',
    steps: [{ action: 'click', locator: { type: 'role', role: 'link', name: 'Sign in' } }],
    providerKey: 'loginGov',
    capturedAt: new Date(),
    schemaVersion: 1,
  }
}

async function seedWithRecording(): Promise<void> {
  await TestCase.deleteMany({})
  await TestCase.create({
    _id: 'tc-1', workspaceId: 'ws-1', planId: 'plan-1', applicationId: 'app-1',
    variantId: VARIANT, name: 'Login as grantee', type: 'fixture', role: ROLE,
    signInNavigation: navigation(),
  })
}

const readNav = async () =>
  (await TestCase.findById('tc-1').lean<{ signInNavigation?: RecordedSignInNavigation }>())?.signInNavigation

describe.skipIf(!mongoReachable)('setSignInNavigationLandingUrlByRole', () => {
  beforeAll(async () => { await mongoose.connection.db!.dropDatabase() })
  afterAll(async () => { try { await mongoose.disconnect() } catch { /* ignore */ } })
  beforeEach(async () => { await seedWithRecording() })

  it('stamps the landing URL onto an existing recording (round-trips through the schema)', async () => {
    expect(await testCaseRepo.setSignInNavigationLandingUrlByRole(VARIANT, ROLE, LANDING)).toBe(true)
    expect((await readNav())?.landingUrl).toBe(LANDING)
  })

  it('matches the role case-insensitively, like every other fixture lookup', async () => {
    expect(await testCaseRepo.setSignInNavigationLandingUrlByRole(VARIANT, 'grantee', LANDING)).toBe(true)
    expect((await readNav())?.landingUrl).toBe(LANDING)
  })

  it('is a no-op when the role has no recording — never creates one', async () => {
    await TestCase.deleteMany({})
    await TestCase.create({
      _id: 'tc-1', workspaceId: 'ws-1', planId: 'plan-1', applicationId: 'app-1',
      variantId: VARIANT, name: 'Login as grantee', type: 'fixture', role: ROLE,
      // no signInNavigation
    })
    expect(await testCaseRepo.setSignInNavigationLandingUrlByRole(VARIANT, ROLE, LANDING)).toBe(false)
    expect(await readNav()).toBeUndefined()
  })

  it('reports false for an unknown role or a blank URL, and leaves the recording untouched', async () => {
    expect(await testCaseRepo.setSignInNavigationLandingUrlByRole(VARIANT, 'nobody', LANDING)).toBe(false)
    expect(await testCaseRepo.setSignInNavigationLandingUrlByRole(VARIANT, ROLE, '')).toBe(false)
    expect((await readNav())?.landingUrl).toBeUndefined()
  })

  it('strips query/fragment at the write seam — never persists a full auth URL (defense in depth)', async () => {
    expect(await testCaseRepo.setSignInNavigationLandingUrlByRole(
      VARIANT, ROLE, 'https://app.example.gov/dashboard?code=SECRET&state=xyz#frag',
    )).toBe(true)
    expect((await readNav())?.landingUrl).toBe('https://app.example.gov/dashboard')
  })

  it('rejects a non-http(s) or unparseable landing URL', async () => {
    expect(await testCaseRepo.setSignInNavigationLandingUrlByRole(VARIANT, ROLE, 'javascript:alert(1)')).toBe(false)
    expect(await testCaseRepo.setSignInNavigationLandingUrlByRole(VARIANT, ROLE, 'not a url')).toBe(false)
    expect((await readNav())?.landingUrl).toBeUndefined()
  })
})
