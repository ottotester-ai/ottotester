/**
 * Connect GitHub with the App's client settings set: an install is saved
 * only after GitHub's sign-in step shows it is the person's own.
 *
 * `/setup` saves nothing and sends the person to GitHub's sign-in with a
 * confirm state. `/authorized` takes them back, swaps the code for a user
 * token, and saves the install only if it is in that person's list. The
 * state works once, for the person who started it.
 *
 * Real Mongo, so "saves nothing" is read from the collection. Better
 * Auth's verification store, which keeps each state's nonce, is a
 * stand-in that behaves like it. GitHub's three calls are replaced: each
 * test says what GitHub answers, and checks the user token is revoked and
 * never logged.
 *
 * Skips when local Mongo on 27018 isn't reachable, like the other
 * integration tests.
 */
import express, { type Express, type NextFunction, type Request, type Response as ExpressResponse } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({ userId: 'u-1' }))
vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: ExpressResponse, next: NextFunction) => {
    ;(req as unknown as { user: { id: string } }).user = { id: session.userId }
    next()
  },
  requireWorkspacePermission: () => (_req: Request, _res: ExpressResponse, next: NextFunction) => next(),
}))
// u-1 and u-2 are both admins of ws-1.
vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  listOrgsForUser: async () => [{ _id: 'org-1', role: 'admin' }],
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspacesInOrgs: async () => [{ _id: 'ws-1', orgId: 'org-1' }],
}))
vi.mock('@server/application/access/index.js', () => ({
  resolveWorkspaceRolesForUser: async () => ({ 'ws-1': 'admin' }),
}))
vi.mock('@server/application/issueTracking/index.js', () => ({
  connectThroughSource: async () => [],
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
const TOKEN = 'ghu_secret_user_token'
const github = vi.hoisted(() => ({
  exchange: vi.fn(),
  reach: vi.fn(),
  revoke: vi.fn(async () => ({ revoked: true, status: 204 }) as { revoked: boolean; status?: number }),
}))
vi.mock('@server/infrastructure/github/userAuthorization.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/github/userAuthorization.js')>()),
  exchangeCodeForUserToken: github.exchange,
  userCanReachInstallation: github.reach,
  revokeUserToken: github.revoke,
}))

// Better Auth's verification store, as the route meets it: a stored value
// comes back once from consume, which deletes it, and not after it expires.
// Better Auth does the same in one database step (`consumeOne`), so two
// uses at once can't both get it.
const verifications = vi.hoisted(() => new Map<string, { value: string; expiresAt: Date }>())
vi.mock('@server/infrastructure/auth/betterAuth.js', () => ({
  getAuth: () => ({
    $context: Promise.resolve({
      internalAdapter: {
        createVerificationValue: async (v: { identifier: string; value: string; expiresAt: Date }) => {
          verifications.set(v.identifier, { value: v.value, expiresAt: v.expiresAt })
          return v
        },
        consumeVerificationValue: async (identifier: string) => {
          const stored = verifications.get(identifier)
          verifications.delete(identifier)
          return stored && stored.expiresAt > new Date() ? { identifier, ...stored } : null
        },
      },
    }),
  }),
}))

const githubRouter = (await import('@server/routes/githubIntegration.js')).default
const { CiIntegration } = await import('@server/db/models/CiIntegration.js')
const { signInstallState, GitHubUserCheckError } = await import('@server/infrastructure/github/index.js')

const TEST_DB = 'ottotester-github-connect-user-check-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`
const WEBHOOK_SECRET = 'test-webhook-secret'
const FRONTEND = 'http://localhost:9999'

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

const ENV = {
  GITHUB_APP_ID: '3775992',
  GITHUB_APP_SLUG: 'ottotester-dev',
  GITHUB_APP_PRIVATE_KEY: Buffer.from('pem').toString('base64'),
  GITHUB_APP_WEBHOOK_SECRET: WEBHOOK_SECRET,
  GITHUB_APP_CLIENT_ID: 'Iv1.abc',
  GITHUB_APP_CLIENT_SECRET: 'client-secret',
  FRONTEND_URL: FRONTEND,
}
const savedEnv: Record<string, string | undefined> = {}

let server: ReturnType<typeof createServer>
let base = ''
let logged: string[] = []

function mountApp(): Express {
  const app: Express = express()
  app.use('/api/integrations/github', githubRouter)
  return app
}

async function get(path: string) {
  const res = await fetch(`${base}/api/integrations/github${path}`, { redirect: 'manual' })
  return { status: res.status, location: res.headers.get('location') ?? '' }
}

/** `/setup` as GitHub's install redirect lands on it; answers the confirm
 * state it hands to GitHub's sign-in. */
async function setup(installationId: number): Promise<{ location: string; confirm: string }> {
  const state = signInstallState('ws-1', session.userId, WEBHOOK_SECRET)
  const res = await get(`/setup?state=${state}&installation_id=${installationId}&setup_action=install`)
  const confirm = res.location.startsWith('https://github.com/') ? new URL(res.location).searchParams.get('state') ?? '' : ''
  return { location: res.location, confirm }
}

const authorized = (confirm: string, query = 'code=the-code') =>
  get(`/authorized?${query}&state=${encodeURIComponent(confirm)}`)

const githubRows = () => CiIntegration.find({ provider: 'github' }).lean<Array<{ workspaceId: string; providerConfig?: unknown }>>()

describe.skipIf(!reachable)('Connect GitHub confirms the install with GitHub', () => {
  beforeEach(async () => {
    await mongoose.connection.db!.dropDatabase()
    verifications.clear()
    for (const [k, v] of Object.entries(ENV)) {
      savedEnv[k] = process.env[k]
      process.env[k] = v
    }
    session.userId = 'u-1'
    github.exchange.mockReset().mockResolvedValue(TOKEN)
    github.reach.mockReset().mockResolvedValue(true)
    github.revoke.mockClear()
    logged = []
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      })
    }
    await new Promise<void>((resolve) => {
      server = createServer(mountApp())
      server.listen(0, () => resolve())
    })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const k of Object.keys(ENV)) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it("sends the person to GitHub's sign-in from /setup, stores the state's nonce, and saves nothing yet", async () => {
    const { location, confirm } = await setup(4242)
    const url = new URL(location)
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize')
    expect(url.searchParams.get('client_id')).toBe('Iv1.abc')
    expect(url.searchParams.get('redirect_uri')).toBe(`${FRONTEND}/api/integrations/github/authorized`)
    expect(confirm).not.toBe('')
    expect([...verifications.keys()]).toEqual([expect.stringMatching(/^github-connect:[A-Za-z0-9_-]+$/)])
    expect([...verifications.values()][0].value).toBe('u-1')
    expect(await githubRows()).toHaveLength(0)
  })

  it('refuses a state whose stored nonce is gone, such as one that expired in the store', async () => {
    const { confirm } = await setup(4242)
    verifications.clear()
    expect((await authorized(confirm)).location).toContain('github=error-expired-state')
    expect(github.exchange).not.toHaveBeenCalled()
  })

  it("saves the install when GitHub lists it among the person's own, and revokes the token", async () => {
    const { confirm } = await setup(4242)
    const res = await authorized(confirm)
    expect(res.location).toContain('/workspaces/ws-1/settings')
    expect(res.location).toContain('github=connected')
    expect(github.exchange).toHaveBeenCalledWith(
      { clientId: 'Iv1.abc', clientSecret: 'client-secret' },
      'the-code',
      `${FRONTEND}/api/integrations/github/authorized`,
    )
    expect(github.reach).toHaveBeenCalledWith(TOKEN, 4242)
    expect(github.revoke).toHaveBeenCalledWith(expect.anything(), TOKEN)
    const rows = await githubRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ workspaceId: 'ws-1', providerConfig: { installationId: 4242 } })
    expect(logged.join('\n')).not.toContain(TOKEN)
  })

  it("saves nothing when the install isn't the person's, and still revokes the token", async () => {
    github.reach.mockResolvedValue(false)
    const { confirm } = await setup(4242)
    const res = await authorized(confirm)
    expect(res.location).toContain('github=error-installation-not-yours')
    expect(await githubRows()).toHaveLength(0)
    expect(github.revoke).toHaveBeenCalledWith(expect.anything(), TOKEN)
    expect(logged.join('\n')).not.toContain(TOKEN)
  })

  it('works once: a second use of the same state is refused', async () => {
    const { confirm } = await setup(4242)
    expect((await authorized(confirm)).location).toContain('github=connected')
    expect((await authorized(confirm, 'code=another-code')).location).toContain('github=error-expired-state')
    expect(github.exchange).toHaveBeenCalledTimes(1)
  })

  it('refuses a state brought back by someone other than the person who started it', async () => {
    const { confirm } = await setup(4242)
    session.userId = 'u-2'
    expect((await authorized(confirm)).location).toContain('github=error-user-mismatch')
    expect(github.exchange).not.toHaveBeenCalled()
    expect(await githubRows()).toHaveLength(0)
  })

  it('refuses an install state passed off as a confirm state', async () => {
    const installState = signInstallState('ws-1', 'u-1', WEBHOOK_SECRET)
    expect((await authorized(installState)).location).toContain('github=error-expired-state')
    expect(github.exchange).not.toHaveBeenCalled()
  })

  it('saves nothing when the person cancels the sign-in, and the state is then used up', async () => {
    const { confirm } = await setup(4242)
    const res = await authorized(confirm, 'error=access_denied')
    expect(res.location).toContain('github=error-authorization-denied')
    expect(github.exchange).not.toHaveBeenCalled()
    expect(await githubRows()).toHaveLength(0)
    // Brought back again with a fresh code, the canceled state is refused.
    expect((await authorized(confirm, 'code=fresh-code')).location).toContain('github=error-expired-state')
    expect(github.exchange).not.toHaveBeenCalled()
  })

  it('still connects when GitHub refuses the revoke, logging only its status', async () => {
    github.revoke.mockResolvedValue({ revoked: false, status: 401 })
    const { confirm } = await setup(4242)
    expect((await authorized(confirm)).location).toContain('github=connected')
    const log = logged.join('\n')
    expect(log).toContain("couldn't revoke the GitHub sign-in token (401)")
    expect(log).not.toContain(TOKEN)
  })

  it('still refuses an install another workspace has, after GitHub confirms it', async () => {
    await CiIntegration.collection.insertOne({
      _id: 'ci-theirs', workspaceId: 'ws-2', provider: 'github', providerConfig: { installationId: 4242 },
    } as never)
    const { confirm } = await setup(4242)
    expect((await authorized(confirm)).location).toContain('github=error-installation-taken')
    expect((await githubRows()).map((r) => r.workspaceId)).toEqual(['ws-2'])
  })

  it("lands on a plain error when GitHub refuses the code, logging neither the code nor GitHub's text", async () => {
    github.exchange.mockRejectedValue(new GitHubUserCheckError('code-refused'))
    const { confirm } = await setup(4242)
    const res = await authorized(confirm)
    expect(res.location).toContain('github=error-unknown')
    expect(await githubRows()).toHaveLength(0)
    const log = logged.join('\n')
    expect(log).toContain('GitHubUserCheckError (code-refused)')
    expect(log).not.toContain('the-code')
  })

  it('saves at /setup, as before, when the client settings are not set', async () => {
    delete process.env.GITHUB_APP_CLIENT_ID
    delete process.env.GITHUB_APP_CLIENT_SECRET
    const { location } = await setup(4242)
    expect(location).toContain('github=connected')
    expect(await githubRows()).toHaveLength(1)
  })
})
