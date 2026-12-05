/**
 * Only the install callback writes a GitHub connection's install id, and
 * it won't take one another workspace has.
 *
 * The id mints GitHub tokens for its install's repositories, so a body
 * that could set it could point a workspace at another customer's
 * install. Against real Mongo, both doors:
 *   - the API: create and update refuse `providerConfig`, a create naming
 *     `provider: 'github'` is refused, and an update of other fields
 *     leaves the stored install id alone;
 *   - the callback: it saves the id it is given, re-connects the install
 *     this workspace has, and refuses one connected to another workspace.
 * The repository is real, so "saves nothing" is read back from the
 * collection.
 *
 * Skips when local Mongo on 27018 isn't reachable, like the other
 * integration tests.
 */
import express, { type Express, type NextFunction, type Request, type Response as ExpressResponse } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A webhook connection's secret is encrypted on save.
process.env.MASTER_KEY ??= Buffer.alloc(32, 'k').toString('base64')

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: ExpressResponse, next: NextFunction) => {
    ;(req as unknown as { user: { id: string } }).user = { id: 'u-1' }
    next()
  },
  requireWorkspacePermission: () => (req: Request, _res: ExpressResponse, next: NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = String(
      (req.params as Record<string, string>).workspaceId,
    )
    next()
  },
}))
// The callback's own permission check: u-1 is an admin of ws-1.
vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  listOrgsForUser: async () => [{ _id: 'org-1', role: 'admin' }],
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspacesInOrgs: async () => [{ _id: 'ws-1', orgId: 'org-1' }],
}))
vi.mock('@server/application/access/index.js', () => ({
  resolveWorkspaceRolesForUser: async () => ({ 'ws-1': 'admin' }),
}))
// After saving the install, the callback connects issue trackers through
// it; that reaches GitHub and is not under test.
vi.mock('@server/application/issueTracking/index.js', () => ({
  connectThroughSource: async () => [],
  disconnectAppSignIn: async () => 0,
}))
vi.mock('@server/infrastructure/github/githubApiClient.js', () => ({
  getInstallation: vi.fn(),
  getInstallationOctokit: vi.fn(),
  listRepositories: vi.fn(),
  invalidateInstallationCache: vi.fn(),
  createCheckRun: vi.fn(),
  updateCheckRun: vi.fn(),
}))
vi.mock('@server/application/ci/triggerDispatcher.js', () => ({
  dispatchMatchedRules: vi.fn(),
  dispatchRerunFromCheckRun: vi.fn(),
}))

const ciIntegrationsRouter = (await import('@server/routes/ciIntegrations.js')).default
const githubRouter = (await import('@server/routes/githubIntegration.js')).default
const ciIntegrationsRepo = await import('@server/domain/ci/integrations/index.js')
const { CiIntegration } = await import('@server/db/models/CiIntegration.js')
const { signInstallState } = await import('@server/infrastructure/github/index.js')

const TEST_DB = 'ottotester-ci-integrations-install-id-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`
const WEBHOOK_SECRET = 'test-webhook-secret'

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

const ENV_KEYS = [
  'GITHUB_APP_ID', 'GITHUB_APP_SLUG', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_WEBHOOK_SECRET', 'FRONTEND_URL',
  // Unset here: this file drives the callback saving at /setup. The
  // sign-in step after install has its own test.
  'GITHUB_APP_CLIENT_ID', 'GITHUB_APP_CLIENT_SECRET',
] as const
const savedEnv: Record<string, string | undefined> = {}

let server: ReturnType<typeof createServer>
let base = ''

function mountApp(): Express {
  const app: Express = express()
  app.use(express.json())
  app.use('/api/workspaces/:workspaceId/ci-integrations', ciIntegrationsRouter)
  app.use('/api/integrations/github', githubRouter)
  return app
}

async function send(method: 'POST' | 'PUT', path: string, body: unknown) {
  const res = await fetch(`${base}/api/workspaces/ws-1/ci-integrations${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

/** The install callback, as GitHub's redirect lands on it. */
async function setup(installationId: number) {
  const state = signInstallState('ws-1', 'u-1', WEBHOOK_SECRET)
  const res = await fetch(
    `${base}/api/integrations/github/setup?state=${state}&installation_id=${installationId}&setup_action=install`,
    { redirect: 'manual' },
  )
  return { status: res.status, location: res.headers.get('location') ?? '' }
}

const stored = () => CiIntegration.find({}).lean<Array<{ workspaceId: string; provider: string; providerConfig?: unknown; secret?: unknown }>>()

describe.skipIf(!reachable)('only the install callback writes a GitHub install id', () => {
  beforeEach(async () => {
    await mongoose.connection.db!.dropDatabase()
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
    process.env.GITHUB_APP_ID = '3775992'
    process.env.GITHUB_APP_SLUG = 'ottotester-dev'
    process.env.GITHUB_APP_PRIVATE_KEY = Buffer.from('pem').toString('base64')
    process.env.GITHUB_APP_WEBHOOK_SECRET = WEBHOOK_SECRET
    process.env.FRONTEND_URL = 'http://localhost:9999'
    delete process.env.GITHUB_APP_CLIENT_ID
    delete process.env.GITHUB_APP_CLIENT_SECRET
    await new Promise<void>((resolve) => {
      server = createServer(mountApp())
      server.listen(0, () => resolve())
    })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('saves the install id the callback is given, and no secret', async () => {
    const res = await setup(4242)
    expect(res.status).toBe(302)
    expect(res.location).toContain('github=connected')
    const rows = await stored()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ workspaceId: 'ws-1', provider: 'github', providerConfig: { installationId: 4242 } })
    expect(rows[0].secret).toBeUndefined()
  })

  // The callback's id comes from a URL the person can edit, so an install
  // another workspace already has is refused.
  it('refuses an install already connected to another workspace, and changes nothing', async () => {
    await CiIntegration.collection.insertOne({
      _id: 'ci-theirs', workspaceId: 'ws-2', provider: 'github', providerConfig: { installationId: 4242 },
    } as never)
    const res = await setup(4242)
    expect(res.status).toBe(302)
    expect(res.location).toContain('/workspaces/ws-1/settings')
    expect(res.location).toContain('github=error-installation-taken')
    const rows = await stored()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ workspaceId: 'ws-2', providerConfig: { installationId: 4242 } })
  })

  it('refuses an install another workspace holds as a string id', async () => {
    // The old API took any `providerConfig`, so an id may be stored as text.
    await CiIntegration.collection.insertOne({
      _id: 'ci-theirs', workspaceId: 'ws-2', provider: 'github', providerConfig: { installationId: '4242' },
    } as never)
    expect((await setup(4242)).location).toContain('github=error-installation-taken')
    expect(await stored()).toHaveLength(1)
  })

  it('keeps this workspace\'s own connection when a connect to another workspace\'s install is refused', async () => {
    await setup(5151)
    await CiIntegration.collection.insertOne({
      _id: 'ci-theirs', workspaceId: 'ws-2', provider: 'github', providerConfig: { installationId: 4242 },
    } as never)
    expect((await setup(4242)).location).toContain('github=error-installation-taken')
    const ours = await CiIntegration.findOne({ workspaceId: 'ws-1', provider: 'github' }).lean<{ providerConfig: unknown }>()
    expect(ours?.providerConfig).toEqual({ installationId: 5151 })
  })

  it('accepts a re-connect of the install this workspace already has', async () => {
    expect((await setup(4242)).location).toContain('github=connected')
    expect((await setup(4242)).location).toContain('github=connected')
    const rows = await stored()
    expect(rows).toHaveLength(1)
    expect(rows[0].providerConfig).toEqual({ installationId: 4242 })
  })

  it('moves this workspace to another install connected nowhere else', async () => {
    await setup(4242)
    expect((await setup(5151)).location).toContain('github=connected')
    const rows = await stored()
    expect(rows).toHaveLength(1)
    expect(rows[0].providerConfig).toEqual({ installationId: 5151 })
  })

  it('refuses a create that sends providerConfig, and saves nothing', async () => {
    const res = await send('POST', '', {
      provider: 'webhook',
      callbackUrl: 'https://ci.example.test/hook',
      providerConfig: { installationId: 9999 },
    })
    expect(res).toEqual({ status: 400, body: { error: "'providerConfig' is set by OttoTester and can't be sent." } })
    expect(await stored()).toHaveLength(0)
  })

  it('refuses a create of a GitHub connection, with or without an install id', async () => {
    for (const body of [{ provider: 'github' }, { provider: 'github', providerConfig: { installationId: 9999 } }]) {
      const res = await send('POST', '', body)
      expect(res.status).toBe(400)
    }
    expect((await send('POST', '', { provider: 'github' })).body.error)
      .toBe('A GitHub connection is made with Connect GitHub in workspace settings, not through this route.')
    expect(await stored()).toHaveLength(0)
  })

  it('refuses an update that sends providerConfig, and keeps the install id the callback saved', async () => {
    await setup(4242)
    const [row] = await CiIntegration.find({ provider: 'github' }).lean<Array<{ _id: string }>>()
    const res = await send('PUT', `/${row._id}`, { providerConfig: { installationId: 9999, accountLogin: 'someone-else' } })
    expect(res.status).toBe(400)
    expect((await stored())[0].providerConfig).toEqual({ installationId: 4242 })
  })

  it('leaves the install id alone when an update changes other fields', async () => {
    await setup(4242)
    const [row] = await CiIntegration.find({ provider: 'github' }).lean<Array<{ _id: string }>>()
    const res = await send('PUT', `/${row._id}`, { preferences: { fireStartedEvent: true } })
    expect(res.status).toBe(200)
    expect((await stored())[0].providerConfig).toEqual({ installationId: 4242 })
  })

  it('still creates a webhook connection without providerConfig', async () => {
    const res = await send('POST', '', { provider: 'webhook', callbackUrl: 'https://ci.example.test/hook' })
    expect(res.status).toBe(201)
    const rows = await stored()
    expect(rows).toHaveLength(1)
    expect(rows[0].providerConfig).toBeUndefined()
  })

  it('writes only the named fields when the repository is handed more', async () => {
    // A caller that slips `providerConfig` past the type still writes none.
    await ciIntegrationsRepo.create({
      workspaceId: 'ws-1',
      provider: 'webhook',
      callbackUrl: 'https://ci.example.test/hook',
      secret: 's3cret',
      providerConfig: { installationId: 9999 },
    } as Parameters<typeof ciIntegrationsRepo.create>[0])
    const doc = await CiIntegration.findOne({ workspaceId: 'ws-1' })
    await ciIntegrationsRepo.updateOneByIdInWorkspace(String(doc!._id), 'ws-1', {
      providerConfig: { installationId: 9999 },
    } as Parameters<typeof ciIntegrationsRepo.updateOneByIdInWorkspace>[2])
    expect((await stored())[0].providerConfig).toBeUndefined()
  })
})
