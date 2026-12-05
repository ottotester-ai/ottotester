/**
 * The filter-only save writes an app's issue filter and nothing else on its
 * tracker settings. Run against real Mongo, because the promise is about
 * the stored document: every other setting keeps the value it has now (not
 * the value the caller read), the scope version goes up in the same write,
 * and an app whose tracker was removed is left with no settings at all,
 * never a half binding holding only a filter. A mocked model can't show
 * any of that. Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-scope-filter-write-integration'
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

const repo = await import('@server/domain/applications/applicationRepository.js')

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

describe.skipIf(!reachable)('setIssueSourceScopeFilter — the filter and nothing else', () => {
  const col = () => mongoose.connection.db!.collection('applications')
  const stored = async () => col().findOne({ _id: 'app-1' as never })
  const SYNCED_AT = new Date('2026-07-01T00:00:00.000Z')

  beforeEach(async () => {
    await col().deleteMany({})
    await col().insertOne({
      _id: 'app-1' as never,
      workspaceId: 'ws-1',
      name: 'Shop',
      issueSource: {
        connectionId: 'c-1',
        projectKeys: ['PROJ'],
        classificationScheme: 'issueType',
        requirementIssueTypeIds: ['10'],
        defectIssueTypeIds: ['20'],
        scopeFilter: 'labels = "web"',
        syncEnabled: true,
        lastSyncedAt: SYNCED_AT,
        syncBookmark: { at: SYNCED_AT },
      },
      issueSourceScopeVersion: 3,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  })

  it('changes the filter, keeps every other setting as stored, and resets the sync position', async () => {
    // A sync records a failure after the caller read the settings. It
    // doesn't change the scope, so the version stays and the write lands,
    // and the failure line must survive it.
    await col().updateOne({ _id: 'app-1' as never }, { $set: { 'issueSource.lastSyncError': { messageKey: 'sign_in_rejected' } } })
    const updated = await repo.setIssueSourceScopeFilter('app-1', 'ws-1', 'labels = "app"', { resetSyncPosition: true, scopeVersion: 3 })
    expect(updated?.issueSource?.scopeFilter).toBe('labels = "app"')
    const doc = await stored()
    expect(doc).toMatchObject({
      issueSourceScopeVersion: 4,
      issueSource: {
        connectionId: 'c-1',
        projectKeys: ['PROJ'],
        requirementIssueTypeIds: ['10'],
        defectIssueTypeIds: ['20'],
        scopeFilter: 'labels = "app"',
        syncEnabled: true,
        lastSyncedAt: null,
        lastSyncError: { messageKey: 'sign_in_rejected' },
      },
    })
    expect(doc?.issueSource).not.toHaveProperty('syncBookmark')
  })

  it('keeps the sync position when asked to', async () => {
    await repo.setIssueSourceScopeFilter('app-1', 'ws-1', 'labels = "web"', { resetSyncPosition: false, scopeVersion: 3 })
    const doc = await stored()
    expect(doc?.issueSource?.lastSyncedAt).toEqual(SYNCED_AT)
    expect(doc?.issueSource).toHaveProperty('syncBookmark')
    expect(doc?.issueSourceScopeVersion).toBe(4)
  })

  it('clears the filter', async () => {
    await repo.setIssueSourceScopeFilter('app-1', 'ws-1', undefined, { resetSyncPosition: true, scopeVersion: 3 })
    expect((await stored())?.issueSource).not.toHaveProperty('scopeFilter')
  })

  it('writes nothing once the tracker was switched while the filter was being checked', async () => {
    // A full save moves the app to another tracker after the caller read
    // version 3, so a filter checked against the old one must not land.
    await col().updateOne({ _id: 'app-1' as never }, {
      $set: { 'issueSource.connectionId': 'c-2', 'issueSource.classificationScheme': 'label' },
      $inc: { issueSourceScopeVersion: 1 },
    })
    const before = await stored()
    expect(await repo.setIssueSourceScopeFilter('app-1', 'ws-1', 'labels = "app"', { resetSyncPosition: true, scopeVersion: 3 })).toBeNull()
    expect(await stored()).toEqual(before)
  })

  it('writes nothing over a newer filter, so its sync position is never kept for an old one', async () => {
    // B saves a new filter (version 4) and a sync moves the position on.
    // A, which read version 3 with the old filter, then tries to put the
    // old filter back keeping the position: refused.
    await col().updateOne({ _id: 'app-1' as never }, {
      $set: { 'issueSource.scopeFilter': 'labels = "new"', 'issueSource.lastSyncedAt': new Date('2026-08-01T00:00:00.000Z') },
      $inc: { issueSourceScopeVersion: 1 },
    })
    const before = await stored()
    expect(await repo.setIssueSourceScopeFilter('app-1', 'ws-1', 'labels = "web"', { resetSyncPosition: false, scopeVersion: 3 })).toBeNull()
    expect(await stored()).toEqual(before)
  })

  it('matches an app that has never been saved since the version field existed', async () => {
    await col().updateOne({ _id: 'app-1' as never }, { $unset: { issueSourceScopeVersion: '' } })
    const updated = await repo.setIssueSourceScopeFilter('app-1', 'ws-1', 'labels = "app"', { resetSyncPosition: true, scopeVersion: 0 })
    expect(updated?.issueSource?.scopeFilter).toBe('labels = "app"')
    expect((await stored())?.issueSourceScopeVersion).toBe(1)
  })

  it('writes nothing to an app whose tracker was removed', async () => {
    await col().updateOne({ _id: 'app-1' as never }, { $unset: { issueSource: '' } })
    const before = await stored()
    expect(await repo.setIssueSourceScopeFilter('app-1', 'ws-1', 'labels = "app"', { resetSyncPosition: true, scopeVersion: 3 })).toBeNull()
    expect(await stored()).toEqual(before)
  })

  it('writes nothing to an app in another workspace', async () => {
    const before = await stored()
    expect(await repo.setIssueSourceScopeFilter('app-1', 'ws-2', 'labels = "app"', { resetSyncPosition: true, scopeVersion: 3 })).toBeNull()
    expect(await stored()).toEqual(before)
  })
})
