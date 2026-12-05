/**
 * Real-Mongo test for the `filterJql` → `scopeFilter` startup step.
 * Seeds raw documents, because the Mongoose schema no longer knows the old
 * field, then checks the rename, the both-fields case, rows it must leave
 * alone, and that a second run changes nothing.
 */
import mongoose from 'mongoose'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { renameIssueSourceFilter } from '../renameIssueSourceFilter.js'

const TEST_DB = 'ottotester-rename-issue-source-filter-integration'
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

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

const binding = (extra: Record<string, unknown>) => ({
  connectionId: 'c1', projectKeys: ['PROJ'], classificationScheme: 'issueType', ...extra,
})

describe.skipIf(!reachable)('renameIssueSourceFilter', () => {
  const col = () => mongoose.connection.db!.collection('applications')

  beforeEach(async () => {
    await col().deleteMany({})
    await col().insertMany([
      { _id: 'old' as never, workspaceId: 'ws', name: 'a', issueSource: binding({ filterJql: 'labels = web' }) },
      { _id: 'both' as never, workspaceId: 'ws', name: 'b', issueSource: binding({ filterJql: 'old', scopeFilter: 'new' }) },
      { _id: 'new' as never, workspaceId: 'ws', name: 'c', issueSource: binding({ scopeFilter: 'labels = app' }) },
      { _id: 'none' as never, workspaceId: 'ws', name: 'd', issueSource: binding({}) },
      { _id: 'unbound' as never, workspaceId: 'ws', name: 'e' },
    ])
  })

  it('moves filterJql to scopeFilter, keeps scopeFilter when both exist, and leaves the rest alone', async () => {
    const res = await renameIssueSourceFilter()
    expect(res).toEqual({ renamed: 1, droppedDuplicate: 1 })

    const byId = Object.fromEntries((await col().find({}).toArray()).map((d) => [String(d._id), d]))
    expect(byId.old.issueSource).toEqual(binding({ scopeFilter: 'labels = web' }))
    expect(byId.both.issueSource).toEqual(binding({ scopeFilter: 'new' }))
    expect(byId.new.issueSource).toEqual(binding({ scopeFilter: 'labels = app' }))
    expect(byId.none.issueSource).toEqual(binding({}))
    expect(byId.unbound.issueSource).toBeUndefined()
  })

  it('changes nothing on a second run', async () => {
    await renameIssueSourceFilter()
    const once = await col().find({}).sort({ _id: 1 }).toArray()
    expect(await renameIssueSourceFilter()).toEqual({ renamed: 0, droppedDuplicate: 0 })
    expect(await col().find({}).sort({ _id: 1 }).toArray()).toEqual(once)
  })

  it('the renamed filter is what the model reads back', async () => {
    await renameIssueSourceFilter()
    const { Application } = await import('@server/db/models/Application.js')
    const app = await Application.findById('old').lean()
    expect(app?.issueSource?.scopeFilter).toBe('labels = web')
  })
})
