/**
 * A connection an app's issue source reads through is never deleted, on any
 * delete path, against real Mongo through the real routes, application layer
 * and repositories:
 *
 *   - `DELETE /issue-trackers/:id` refuses with 409, naming the apps;
 *   - `DELETE /ci-integrations/github` refuses while an app uses the
 *     connection the App signs in, deleting neither it nor the install;
 *   - `DELETE /ci-integrations/:id` on the GitHub install record does the
 *     same, so it can't go round the check;
 *   - a connection signed in with a token is kept, and an app using it
 *     doesn't stop the GitHub disconnect;
 *   - with no app using it, a connection is deleted as before.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const TEST_URI = 'mongodb://localhost:27018/ottotester-tracker-disconnect-in-use'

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

vi.mock('@server/infrastructure/auth/middleware.js', async (orig) => {
  const real = await orig<Record<string, unknown>>()
  const pass = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    ;(req as unknown as { workspaceRole: string }).workspaceRole = 'admin'
    next()
  }
  return { ...real, requireWorkspacePermission: pass }
})

const ciIntegrationsRepo = await import('@server/domain/ci/integrations/index.js')
const issueTrackersRepo = await import('@server/domain/issueTrackers/index.js')
await import('@server/domain/applications/applicationRepository.js')

let server: ReturnType<typeof createServer> | null = null
let base = ''

beforeAll(async () => {
  if (!reachable) return
  const app: Express = express()
  app.use(express.json())
  app.use('/issue-trackers', (await import('@server/routes/issueTrackers.js')).default)
  app.use('/ci-integrations', (await import('@server/routes/ciIntegrations.js')).default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
}, 120_000)

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
  if (reachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

const db = () => mongoose.connection.db!
const remove = (path: string) => fetch(`${base}${path}`, { method: 'DELETE' })
const count = (collection: string, filter: Record<string, unknown> = {}) =>
  db().collection(collection).countDocuments({ workspaceId: 'ws-1', ...filter })

/** An app in the workspace whose issue source reads through `connectionId`. */
async function appUsing(name: string, connectionId: string, workspaceId = 'ws-1') {
  const now = new Date()
  await db().collection('applications').insertOne({
    _id: `app-${name}-${workspaceId}` as never,
    workspaceId,
    name,
    issueSource: { connectionId, projectKeys: ['acme/shop'], classificationScheme: 'label' },
    createdAt: now,
    updatedAt: now,
  })
}

/** A token connection, written straight to the collection: the secret's
 * encrypt setter needs a key this test has no reason to set. */
async function tokenConnection(id: string) {
  const now = new Date()
  await db().collection('issuetrackerconnections').insertOne({
    _id: id as never, workspaceId: 'ws-1', provider: 'github', secret: 'enc', providerConfig: { account: 'mlee' }, signIn: 'token', createdAt: now, updatedAt: now,
  })
}

beforeEach(async () => {
  if (!reachable) return
  for (const c of ['applications', 'issuetrackerconnections', 'ciintegrations']) await db().collection(c).deleteMany({})
})

describe.skipIf(!reachable)('disconnecting a connection an app uses', () => {
  it('the tracker delete refuses with 409, naming every app, and keeps the connection', async () => {
    const conn = await issueTrackersRepo.create({ workspaceId: 'ws-1', provider: 'github', providerConfig: { account: 'acme' }, signIn: 'app' })
    await appUsing('Docs Site', conn._id)
    await appUsing('Demo Shop', conn._id)
    // Another workspace's app with the same id doesn't count.
    await appUsing('Elsewhere', conn._id, 'ws-2')
    const res = await remove(`/issue-trackers/${conn._id}`)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({
      error: "Can't disconnect GitHub Issues: Demo Shop and Docs Site import issues from it. Pick another source for those apps first.",
      apps: ['Demo Shop', 'Docs Site'],
    })
    expect(await count('issuetrackerconnections')).toBe(1)
  })

  it('the tracker delete says "that app" for one, and deletes once no app uses it', async () => {
    const conn = await issueTrackersRepo.create({ workspaceId: 'ws-1', provider: 'github', providerConfig: { account: 'acme' }, signIn: 'app' })
    await appUsing('Demo Shop', conn._id)
    const refused = await remove(`/issue-trackers/${conn._id}`)
    expect((await refused.json()).error).toBe(
      "Can't disconnect GitHub Issues: Demo Shop imports issues from it. Pick another source for that app first.",
    )
    await db().collection('applications').deleteMany({})
    expect((await remove(`/issue-trackers/${conn._id}`)).status).toBe(200)
    expect(await count('issuetrackerconnections')).toBe(0)
  })

  it('the GitHub disconnect refuses while an app uses the connection the App signs in, deleting nothing', async () => {
    await ciIntegrationsRepo.upsertGitHubInstallation('ws-1', { installationId: 42 })
    const conn = await issueTrackersRepo.create({ workspaceId: 'ws-1', provider: 'github', providerConfig: { account: 'acme' }, signIn: 'app' })
    await appUsing('Demo Shop', conn._id)
    const res = await remove('/ci-integrations/github')
    expect(res.status).toBe(409)
    expect((await res.json()).apps).toEqual(['Demo Shop'])
    expect(await count('issuetrackerconnections')).toBe(1)
    expect(await count('ciintegrations')).toBe(1)
  })

  it("the install record's own delete takes the same path, and can't go round the check", async () => {
    const install = await ciIntegrationsRepo.upsertGitHubInstallation('ws-1', { installationId: 42 })
    const conn = await issueTrackersRepo.create({ workspaceId: 'ws-1', provider: 'github', providerConfig: { account: 'acme' }, signIn: 'app' })
    await appUsing('Demo Shop', conn._id)
    const res = await remove(`/ci-integrations/${install._id}`)
    expect(res.status).toBe(409)
    expect(await count('issuetrackerconnections')).toBe(1)
    expect(await count('ciintegrations')).toBe(1)

    // With the app moved off, the same delete removes the connection, then
    // the install.
    await db().collection('applications').deleteMany({})
    expect((await remove(`/ci-integrations/${install._id}`)).status).toBe(200)
    expect(await count('issuetrackerconnections')).toBe(0)
    expect(await count('ciintegrations')).toBe(0)
  })

  it("keeps a token connection, and an app using it doesn't stop the GitHub disconnect", async () => {
    await ciIntegrationsRepo.upsertGitHubInstallation('ws-1', { installationId: 42 })
    await tokenConnection('tok-1')
    await appUsing('Demo Shop', 'tok-1')
    const res = await remove('/ci-integrations/github')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, trackersRemoved: 0, installRemoved: true })
    expect(await count('issuetrackerconnections', { signIn: 'token' })).toBe(1)
  })
})
