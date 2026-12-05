/**
 * Real-Mongoose integration test for TermsConsent. Covers what a
 * mocked model can't: the `(userId, termsVersion)` unique index, the
 * idempotent re-accept (original timestamp preserved), and the
 * append-on-new-version history. Probe Mongo at dev port 27018; skip if
 * down.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { TermsConsent } from '@server/db/models/TermsConsent.js'
import * as termsConsentRepo from '../termsConsentRepository.js'

const TEST_DB = 'ottotester-terms-consent-integration'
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

const reachable = await probeMongo()
const suite = reachable ? describe : describe.skip
if (!reachable) {
  // eslint-disable-next-line no-console
  console.warn(`[termsConsent.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

suite('TermsConsent (real Mongoose)', () => {
  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) await mongoose.connect(TEST_URI)
    await TermsConsent.init()
  })
  afterAll(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  })
  beforeEach(async () => {
    await TermsConsent.deleteMany({})
  })

  it('records a consent row with a server-stamped timestamp', async () => {
    const row = await termsConsentRepo.recordConsent('user-1', 'v1')
    expect(row.userId).toBe('user-1')
    expect(row.termsVersion).toBe('v1')
    expect(row.acceptedTermsAt).toBeInstanceOf(Date)
    expect(await termsConsentRepo.hasAccepted('user-1', 'v1')).toBe(true)
    expect(await termsConsentRepo.hasAccepted('user-1', 'v2')).toBe(false)
  })

  it('is idempotent on (userId, version) — re-accept keeps the ORIGINAL timestamp', async () => {
    const first = await termsConsentRepo.recordConsent('user-1', 'v1')
    await new Promise((r) => setTimeout(r, 10))
    const second = await termsConsentRepo.recordConsent('user-1', 'v1')

    expect(second._id).toBe(first._id) // same row
    expect(second.acceptedTermsAt.getTime()).toBe(first.acceptedTermsAt.getTime()) // not slid forward
    expect(await TermsConsent.countDocuments({ userId: 'user-1' })).toBe(1)
  })

  it('appends a new row for a new version (consent history preserved)', async () => {
    await termsConsentRepo.recordConsent('user-1', 'v1')
    await termsConsentRepo.recordConsent('user-1', 'v2')

    expect(await TermsConsent.countDocuments({ userId: 'user-1' })).toBe(2)
    const latest = await termsConsentRepo.findLatestForUser('user-1')
    expect(latest?.termsVersion).toBe('v2')
  })

  it('reads the newer version as latest when two consents share a millisecond, whichever was saved first', async () => {
    // Forced, not hoped for: the same acceptedTermsAt on both rows.
    const at = new Date(Date.UTC(2026, 10, 15, 3, 0, 0, 123))
    const col = mongoose.connection.db!.collection(TermsConsent.collection.collectionName)
    for (const [userId, order] of [['user-older-first', ['2026-01-01', '2026-06-01']], ['user-newer-first', ['2026-06-01', '2026-01-01']]] as const) {
      for (const termsVersion of order) {
        await col.insertOne({ _id: `${userId}-${termsVersion}` as never, userId, termsVersion, acceptedTermsAt: at })
      }
      expect((await termsConsentRepo.findLatestForUser(userId))?.termsVersion).toBe('2026-06-01')
    }
  })
})
