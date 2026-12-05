/**
 * The plain application create and update take field names only. A Mongo
 * operator (`$set`) or a dotted path (`issueTracking.token`) in a request
 * body would write past the checks the route ran: here, the failed-test
 * repository check and the removal of saved tokens. Run against real Mongo
 * through the real update builder, checking that nothing is written.
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-plain-field-writes-integration'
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

describe.skipIf(!reachable)('plain application writes take field names only', () => {
  const col = () => mongoose.connection.db!.collection('applications')
  const stored = async () => col().findOne({ _id: 'app-1' as never })

  beforeEach(async () => {
    await col().deleteMany({})
    await col().insertOne({ _id: 'app-1' as never, workspaceId: 'ws-1', name: 'Shop', createdAt: new Date(), updatedAt: new Date() })
  })

  it.each([
    ['an operator', { $set: { failedTestRepositoryId: '999', issueTracking: { provider: 'github', token: 'x', repo: 'a/b' } } }],
    ['a dotted path', { 'issueTracking.token': 'x' }],
  ])('update refuses %s and writes nothing', async (_label, patch) => {
    const before = await stored()
    await expect(repo.updateOneByIdInWorkspace('app-1', 'ws-1', patch)).rejects.toBeInstanceOf(repo.NonFieldKeyError)
    expect(await stored()).toEqual(before)
  })

  it('update still saves plain fields', async () => {
    await repo.updateOneByIdInWorkspace('app-1', 'ws-1', { name: 'Storefront', failedTestRepositoryId: '22' })
    expect(await stored()).toMatchObject({ name: 'Storefront', failedTestRepositoryId: '22' })
  })

  it.each([
    ['an operator', { $set: { failedTestRepositoryId: '999' } }],
    ['a dotted path', { 'issueTracking.token': 'x' }],
  ])('create refuses %s and saves nothing', async (_label, extra) => {
    await expect(repo.create({ workspaceId: 'ws-1', name: 'New', ...extra } as never)).rejects.toBeInstanceOf(repo.NonFieldKeyError)
    expect(await col().countDocuments({ name: 'New' })).toBe(0)
  })
})
