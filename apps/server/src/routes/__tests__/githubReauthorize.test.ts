/**
 * GET /api/workspaces/:workspaceId/github/installations/:installationId/reauthorize
 * (workspace-scoped re-authorize endpoint).
 *
 * What this test covers:
 *   - 503 when GitHub App is not configured
 *   - 400 on an invalid (non-numeric) installation id
 *   - 403 when no integration record exists for the installationId
 *   - 403 when the integration record belongs to a DIFFERENT workspace
 *   - 302 to GitHub with a signed state token AND installation_id param
 *     when the caller is authorized
 *   - 302 destination URL must include `installation_id=<id>` (the
 *     mechanism that pins GitHub to this specific installation)
 *   - The signed `state` token is verifiable back to (workspaceId, userId)
 */
import express, { type Request, type Response, type NextFunction, type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Mocks (must precede dynamic imports) ─────────────────────────────

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    ;(req as unknown as { user: { id: string } }).user = { id: 'u-1' }
    next()
  },
  requireWorkspaceMember: (req: Request, _res: Response, next: NextFunction) => {
    const raw = req.params.workspaceId
    ;(req as unknown as { workspaceId: string; user: { id: string } }).workspaceId =
      Array.isArray(raw) ? raw[0] : raw
    next()
  },
  requireWorkspacePermission: (_action: string) => (req: Request, _res: Response, next: NextFunction) => {
    next()
  },
}))

vi.mock('@server/domain/ci/integrations/index.js', () => ({
  findByGitHubInstallationId: vi.fn(),
  upsertGitHubInstallation: vi.fn(),
  deleteByGitHubInstallationId: vi.fn(),
}))

// Mock githubApiClient.js to stub the Octokit-dependent functions.
// The full `index.ts` barrel re-exports from the pure-crypto modules
// (installState, webhookSignature, githubAppConfig) without triggering
// the @octokit chain once githubApiClient.js is mocked.
vi.mock('@server/infrastructure/github/githubApiClient.js', () => ({
  getInstallation: vi.fn(),
  listRepositories: vi.fn(),
  invalidateInstallationCache: vi.fn(),
  _caches: {
    get installationCache() { return new Map() },
    clearInstallationCache: vi.fn(),
  },
}))

// Mock githubAppConfig.js so we can control isGitHubAppConfigured and
// getGitHubAppConfig returns a fixed test config (slug, webhookSecret).
// buildInstallUrl is the real implementation — tests assert on the URL
// it produces.
vi.mock('@server/infrastructure/github/githubAppConfig.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('@server/infrastructure/github/githubAppConfig.js')>()
  return {
    ...original,
    isGitHubAppConfigured: vi.fn().mockReturnValue(true),
    getGitHubAppConfig: vi.fn().mockReturnValue({
      appId: '111',
      slug: 'test-app',
      privateKey: 'pem',
      webhookSecret: 'test-secret',
    }),
    // Keep real buildInstallUrl so tests can assert on the URL shape.
    buildInstallUrl: original.buildInstallUrl,
  }
})

const { githubWorkspaceScopedRouter } = await import('@server/routes/githubIntegration.js')
import { findByGitHubInstallationId } from '@server/domain/ci/integrations/index.js'
import { isGitHubAppConfigured } from '@server/infrastructure/github/githubAppConfig.js'
import { verifyInstallState } from '@server/infrastructure/github/installState.js'

// ── Test server setup ────────────────────────────────────────────────

let server: ReturnType<typeof createServer> | null = null
let base = ''

const WORKSPACE_ID = 'ws-abc'
const OTHER_WORKSPACE_ID = 'ws-xyz'
const WEBHOOK_SECRET = 'test-secret'
const ENV_KEYS = [
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
] as const
const savedEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  vi.clearAllMocks()
  vi.mocked(isGitHubAppConfigured).mockReturnValue(true)

  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  process.env.GITHUB_APP_ID = '111'
  process.env.GITHUB_APP_SLUG = 'test-app'
  process.env.GITHUB_APP_PRIVATE_KEY = Buffer.from('pem').toString('base64')
  process.env.GITHUB_APP_WEBHOOK_SECRET = WEBHOOK_SECRET

  const app: Express = express()
  app.use(express.json())
  // Inline middleware mirrors what the real requireWorkspaceMember does:
  // inject workspaceId + user from the route param before the router runs.
  app.use('/api/workspaces/:workspaceId/github', (req, _res, next) => {
    const raw = req.params.workspaceId
    const wid = Array.isArray(raw) ? raw[0] : raw
    ;(req as unknown as { workspaceId: string; user: { id: string } }).workspaceId = wid
    ;(req as unknown as { user: { id: string } }).user = { id: 'u-1' }
    next()
  }, githubWorkspaceScopedRouter)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/workspaces/${WORKSPACE_ID}/github`
})

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = null
  }
})

// ── Tests ──────────────────────────────────────────────────────────────

describe('GET /installations/:installationId/reauthorize', () => {
  it('503s when the GitHub App is not configured', async () => {
    vi.mocked(isGitHubAppConfigured).mockReturnValue(false)
    const res = await fetch(`${base}/installations/42/reauthorize`, { redirect: 'manual' })
    expect(res.status).toBe(503)
  })

  it('400s on a non-numeric installation id', async () => {
    const res = await fetch(`${base}/installations/not-a-number/reauthorize`, { redirect: 'manual' })
    expect(res.status).toBe(400)
    expect(findByGitHubInstallationId).not.toHaveBeenCalled()
  })

  it('403s when no integration record exists for the installationId', async () => {
    vi.mocked(findByGitHubInstallationId).mockResolvedValueOnce(null)
    const res = await fetch(`${base}/installations/42/reauthorize`, { redirect: 'manual' })
    expect(res.status).toBe(403)
  })

  it('403s when the installationId belongs to a DIFFERENT workspace', async () => {
    vi.mocked(findByGitHubInstallationId).mockResolvedValueOnce({
      _id: 'int-1',
      workspaceId: OTHER_WORKSPACE_ID, // ← not the caller's workspace
      provider: 'github',
      providerConfig: { installationId: 42 },
    } as unknown as Awaited<ReturnType<typeof findByGitHubInstallationId>>)

    const res = await fetch(`${base}/installations/42/reauthorize`, { redirect: 'manual' })
    expect(res.status).toBe(403)
  })

  it('302s to GitHub with installation_id in the URL when authorized', async () => {
    vi.mocked(findByGitHubInstallationId).mockResolvedValueOnce({
      _id: 'int-1',
      workspaceId: WORKSPACE_ID,
      provider: 'github',
      providerConfig: { installationId: 42 },
    } as unknown as Awaited<ReturnType<typeof findByGitHubInstallationId>>)

    const res = await fetch(`${base}/installations/42/reauthorize`, { redirect: 'manual' })
    expect(res.status).toBe(302)

    const location = res.headers.get('location') ?? ''
    const url = new URL(location)

    // Must go to GitHub App's installations/new endpoint.
    expect(url.hostname).toBe('github.com')
    expect(url.pathname).toBe('/apps/test-app/installations/new')

    // CRITICAL: installation_id must be pinned so GitHub skips the picker.
    expect(url.searchParams.get('installation_id')).toBe('42')
  })

  it('mints a signed state token verifiable back to (workspaceId, userId)', async () => {
    vi.mocked(findByGitHubInstallationId).mockResolvedValueOnce({
      _id: 'int-1',
      workspaceId: WORKSPACE_ID,
      provider: 'github',
      providerConfig: { installationId: 42 },
    } as unknown as Awaited<ReturnType<typeof findByGitHubInstallationId>>)

    const res = await fetch(`${base}/installations/42/reauthorize`, { redirect: 'manual' })
    expect(res.status).toBe(302)

    const location = res.headers.get('location') ?? ''
    const url = new URL(location)
    const state = url.searchParams.get('state') ?? ''

    // The state must be verifiable back to the workspace + user who
    // initiated the flow — this is the anti-CSRF guarantee.
    expect(state).not.toBe(WORKSPACE_ID)
    const verified = verifyInstallState(state, WEBHOOK_SECRET)
    expect(verified).toEqual({ workspaceId: WORKSPACE_ID, userId: 'u-1' })
  })
})
