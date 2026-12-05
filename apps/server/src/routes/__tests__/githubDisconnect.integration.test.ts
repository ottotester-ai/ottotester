/**
 * Disconnecting GitHub from a workspace, against real Mongo through the real
 * repositories: `DELETE /ci-integrations/github` removes the issue
 * connection signed in through the App, then the App install record.
 *
 *   - both go, and a token connection is kept;
 *   - a second removal that fails leaves the work half done, and pressing
 *     Disconnect again finishes it;
 *   - with nothing left, the call still succeeds.
 *
 * The install record's delete is wrapped so one test can make it fail once.
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const TEST_DB = 'ottotester-github-disconnect-integration'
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

const failInstallDelete = vi.hoisted(() => ({ once: false }))
vi.mock('@server/domain/ci/integrations/index.js', async (orig) => {
  const real = await orig<typeof import('@server/domain/ci/integrations/index.js')>()
  return {
    ...real,
    deleteOneByIdInWorkspace: async (id: string, workspaceId: string) => {
      if (failInstallDelete.once) {
        failInstallDelete.once = false
        throw new Error('write failed')
      }
      return real.deleteOneByIdInWorkspace(id, workspaceId)
    },
  }
})
vi.mock('@server/infrastructure/auth/middleware.js', async (orig) => {
  const real = await orig<Record<string, unknown>>()
  const pass = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    next()
  }
  return { ...real, requireWorkspacePermission: pass }
})

const ciIntegrationsRepo = await import('@server/domain/ci/integrations/index.js')
const issueTrackersRepo = await import('@server/domain/issueTrackers/index.js')

let server: ReturnType<typeof createServer> | null = null
let url = ''

beforeAll(async () => {
  if (!reachable) return
  const app: Express = express()
  app.use(express.json())
  app.use('/ci-integrations', (await import('@server/routes/ciIntegrations.js')).default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/ci-integrations/github`
}, 120_000)

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
  if (reachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

const col = (model: string) => mongoose.model(model).collection
const disconnect = () => fetch(url, { method: 'DELETE' })

describe.skipIf(!reachable)('DELETE /ci-integrations/github', () => {
  beforeEach(async () => {
    failInstallDelete.once = false
    await col('CiIntegration').deleteMany({})
    await col('IssueTrackerConnection').deleteMany({})
    await ciIntegrationsRepo.upsertGitHubInstallation('ws-1', { installationId: 42 })
  })

  it('removes the App-signed issue connection and the install', async () => {
    await issueTrackersRepo.create({ workspaceId: 'ws-1', provider: 'github', providerConfig: { account: 'acme' }, signIn: 'app' })
    const res = await disconnect()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, trackersRemoved: 1, installRemoved: true })
    expect(await col('CiIntegration').countDocuments({ workspaceId: 'ws-1' })).toBe(0)
    expect(await col('IssueTrackerConnection').countDocuments({ workspaceId: 'ws-1' })).toBe(0)
  })

  it('treats a connection with no saved sign-in as signed in through the App', async () => {
    await issueTrackersRepo.create({ workspaceId: 'ws-1', provider: 'github', providerConfig: { account: 'acme' } })
    await disconnect()
    expect(await col('IssueTrackerConnection').countDocuments({ workspaceId: 'ws-1' })).toBe(0)
  })

  it('keeps a connection signed in with a token', async () => {
    // Written straight to the collection: the secret's encrypt setter needs a
    // key this test has no reason to set, and only the sign-in matters here.
    const now = new Date()
    await col('IssueTrackerConnection').insertOne({ _id: 'tok-1' as never, workspaceId: 'ws-1', provider: 'github', secret: 'enc', providerConfig: { account: 'mlee' }, signIn: 'token', createdAt: now, updatedAt: now })
    const res = await disconnect()
    expect(await res.json()).toEqual({ success: true, trackersRemoved: 0, installRemoved: true })
    expect(await col('IssueTrackerConnection').countDocuments({ workspaceId: 'ws-1', signIn: 'token' })).toBe(1)
  })

  it('finishes on a retry after the install removal failed', async () => {
    await issueTrackersRepo.create({ workspaceId: 'ws-1', provider: 'github', providerConfig: { account: 'acme' }, signIn: 'app' })
    failInstallDelete.once = true
    expect((await disconnect()).status).toBe(500)
    // Half done: the issue connection is gone, the install is still here.
    expect(await col('IssueTrackerConnection').countDocuments({ workspaceId: 'ws-1' })).toBe(0)
    expect(await col('CiIntegration').countDocuments({ workspaceId: 'ws-1' })).toBe(1)

    const retry = await disconnect()
    expect(retry.status).toBe(200)
    expect(await retry.json()).toEqual({ success: true, trackersRemoved: 0, installRemoved: true })
    expect(await col('CiIntegration').countDocuments({ workspaceId: 'ws-1' })).toBe(0)
  })

  it('succeeds when both are already gone', async () => {
    await disconnect()
    const again = await disconnect()
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual({ success: true, trackersRemoved: 0, installRemoved: false })
  })

  it('leaves another workspace alone', async () => {
    await ciIntegrationsRepo.upsertGitHubInstallation('ws-2', { installationId: 43 })
    await issueTrackersRepo.create({ workspaceId: 'ws-2', provider: 'github', providerConfig: { account: 'other' }, signIn: 'app' })
    await disconnect()
    expect(await col('CiIntegration').countDocuments({ workspaceId: 'ws-2' })).toBe(1)
    expect(await col('IssueTrackerConnection').countDocuments({ workspaceId: 'ws-2' })).toBe(1)
  })
})
