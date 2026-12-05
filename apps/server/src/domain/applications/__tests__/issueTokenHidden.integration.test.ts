/**
 * An app's saved issue token (`issueTracking`) never leaves the
 * repository, except through the one read that needs it.
 *
 * Two layers, both checked here against real Mongoose: the schema path is
 * `select: false`, so every read leaves it out (lean reads too, which a
 * JSON rule never touches), and the schema's JSON rule drops it from a
 * document. `listAppsWithSavedIssueToken`, the startup step's read, asks
 * for it by name and still gets it.
 *
 * The app is written with the driver directly, as a leftover from before
 * the move to the workspace connection would be.
 */
import mongoose from 'mongoose'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

const repo = await import('../applicationRepository.js')
const { Application } = await import('@server/db/models/Application.js')

const TEST_DB = 'ottotester-app-issue-token-hidden-integration'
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

const SECRET = 'ghp_leftover_secret_token'
const col = () => mongoose.connection.db!.collection('applications')

describe.skipIf(!reachable)('the saved issue token', () => {
  beforeEach(async () => {
    await col().deleteMany({})
    await col().insertOne({
      _id: 'app-1' as never,
      workspaceId: 'ws-1',
      name: 'Web app',
      createdAt: new Date(Date.UTC(2026, 0, 1)),
      updatedAt: new Date(Date.UTC(2026, 0, 1)),
      issueTracking: { provider: 'github', token: SECRET, repo: 'acme/web' },
    })
  })

  it('is left out of lean reads', async () => {
    expect(await repo.findById('app-1')).not.toHaveProperty('issueTracking')
    const [many] = await repo.findManyByIds(['app-1'])
    expect(many).not.toHaveProperty('issueTracking')
  })

  it('is left out of document reads and their JSON', async () => {
    const one = await repo.findOneByIdInWorkspace('app-1', 'ws-1')
    expect(one?.issueTracking).toBeUndefined()
    expect(JSON.stringify(one)).not.toContain(SECRET)
    const [listed] = await repo.listByWorkspace('ws-1')
    expect(JSON.stringify(listed)).not.toContain(SECRET)
  })

  it('is left out of the document an update returns', async () => {
    const updated = await repo.updateOneByIdInWorkspace('app-1', 'ws-1', { description: 'changed' })
    expect(updated?.description).toBe('changed')
    expect(JSON.stringify(updated)).not.toContain(SECRET)
    // The update did not touch the saved token.
    expect((await col().findOne({ _id: 'app-1' as never }))?.issueTracking).toEqual({
      provider: 'github', token: SECRET, repo: 'acme/web',
    })
  })

  it('is dropped from the JSON of a document that still has it in memory', () => {
    const doc = new Application({
      workspaceId: 'ws-1',
      name: 'New app',
      issueTracking: { provider: 'github', token: SECRET, repo: 'acme/web' },
    })
    expect(doc.toJSON()).not.toHaveProperty('issueTracking')
    expect(JSON.stringify(doc)).not.toContain(SECRET)
  })

  it('is still returned to the startup step that moves it', async () => {
    const [saved] = await repo.listAppsWithSavedIssueToken()
    expect(saved?._id).toBe('app-1')
    expect(saved?.issueTracking).toEqual({ provider: 'github', token: SECRET, repo: 'acme/web' })
  })
})
