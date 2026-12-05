/**
 * An organization's OttoCloud credential, against a real database.
 *
 * **Why this cannot be a unit test.** The property under test is what is
 * physically on disk and what a plain model read hands back. A mocked model
 * returns whatever the mock was told to, so it can prove the function was
 * called and never that a bearer secret is unreadable in the collection. The
 * whole point is the shape of the stored value, so the store has to be real.
 *
 * **What it is guarding.** A credential that reaches an audit row, a route
 * response, or a database backup in plaintext. `SlackInstall` and
 * `IssueTrackerConnection` deliberately do not auto-decrypt for that reason,
 * and this follows them: the model stores `enc:v1:…` and only the one
 * function that is about to send it asks for the real value.
 */
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import * as orgSettingsRepo from '../orgSettingsRepository.js'
import { OrganizationSettings } from '@server/db/models/OrganizationSettings.js'

const TEST_DB = 'ottotester-account-key-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

/** Connected at module load, not in `beforeAll`. A `skipIf` reading a flag
 * that `beforeAll` sets is evaluated at collection time, when the flag is
 * still false, so the whole file skips while reporting success. */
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
if (!mongoReachable) console.warn(`[accountKey.integration] Mongo not reachable at ${TEST_URI} — skipping`)

const MASTER_KEY_BEFORE = process.env.MASTER_KEY

beforeAll(() => {
  // 32 bytes base64, so `secretField` can actually encrypt rather than
  // refusing and leaving the value in the clear.
  process.env.MASTER_KEY = Buffer.alloc(32, 7).toString('base64')
})

afterEach(async () => {
  if (mongoReachable) await OrganizationSettings.deleteMany({})
})

afterAll(async () => {
  if (MASTER_KEY_BEFORE === undefined) delete process.env.MASTER_KEY
  else process.env.MASTER_KEY = MASTER_KEY_BEFORE
  if (mongoReachable) {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  }
})

describe.skipIf(!mongoReachable)('an org account key, stored for real', () => {
  it('writes the credential encrypted, never in the clear', async () => {
    await orgSettingsRepo.upsertAccountKeyByOrgId('org-1', { credential: 'occ_super_secret' })

    // Read the raw document, bypassing anything the repository does.
    const raw = await mongoose.connection
      .collection('organizationsettings')
      .findOne({ orgId: 'org-1' })

    expect(raw?.accountCredential).toMatch(/^enc:v1:/)
    expect(JSON.stringify(raw)).not.toContain('occ_super_secret')
  })

  it('stores no account id beside the key', async () => {
    await orgSettingsRepo.upsertAccountKeyByOrgId('org-1', { credential: 'occ_super_secret' })

    const raw = await mongoose.connection
      .collection('organizationsettings')
      .findOne({ orgId: 'org-1' })

    expect(raw).not.toHaveProperty('accountId')
  })

  it('hands back the real credential to the one caller that needs it', async () => {
    await orgSettingsRepo.upsertAccountKeyByOrgId('org-1', { credential: 'occ_super_secret' })

    expect(await orgSettingsRepo.findAccountKeyByOrgId('org-1')).toEqual({
      credential: 'occ_super_secret',
    })
  })

  it('does not decrypt on an ordinary model read', async () => {
    // The property that keeps a secret out of a route response or an audit
    // row that happens to serialize the document.
    await orgSettingsRepo.upsertAccountKeyByOrgId('org-1', { credential: 'occ_super_secret' })

    const doc = await OrganizationSettings.findOne({ orgId: 'org-1' }).lean()

    expect(doc?.accountCredential).toMatch(/^enc:v1:/)
    expect(JSON.stringify(doc)).not.toContain('occ_super_secret')
  })

  it('clears the key', async () => {
    await orgSettingsRepo.upsertAccountKeyByOrgId('org-1', { credential: 'occ_super_secret' })

    await orgSettingsRepo.upsertAccountKeyByOrgId('org-1', null)

    const raw = await mongoose.connection
      .collection('organizationsettings')
      .findOne({ orgId: 'org-1' })
    expect(raw?.accountCredential).toBeUndefined()
    expect(await orgSettingsRepo.findAccountKeyByOrgId('org-1')).toBeNull()
  })

  it('reads a key from a row an older version wrote with an account id beside it', async () => {
    // Written straight to the collection: the shape the previous version
    // stored. The id is ignored and the key still works.
    await orgSettingsRepo.upsertAccountKeyByOrgId('org-2', { credential: 'occ_old' })
    await mongoose.connection
      .collection('organizationsettings')
      .updateOne({ orgId: 'org-2' }, { $set: { accountId: 'acct_2' } })

    expect(await orgSettingsRepo.findAccountKeyByOrgId('org-2')).toEqual({ credential: 'occ_old' })
  })

  it('reads an org with only an old account id and no key as no account', async () => {
    await mongoose.connection
      .collection('organizationsettings')
      .insertOne({ orgId: 'org-3', accountId: 'acct_3' })

    expect(await orgSettingsRepo.findAccountKeyByOrgId('org-3')).toBeNull()
  })

  it('replaces the key on a second write, so a rotation finishes', async () => {
    await orgSettingsRepo.upsertAccountKeyByOrgId('org-1', { credential: 'occ_first' })

    await orgSettingsRepo.upsertAccountKeyByOrgId('org-1', { credential: 'occ_second' })

    const key = await orgSettingsRepo.findAccountKeyByOrgId('org-1')
    expect(key?.credential).toBe('occ_second')
  })

  it('leaves an org that never had one untouched', async () => {
    expect(await orgSettingsRepo.findAccountKeyByOrgId('never-configured')).toBeNull()
  })
})
