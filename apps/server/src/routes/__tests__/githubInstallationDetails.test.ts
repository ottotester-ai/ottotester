/**
 * GET /api/workspaces/:workspaceId/github/installations/:installationId/details
 * (workspace-scoped GitHub installation-details endpoint).
 *
 * What this test covers:
 *   - 503 when GitHub App is not configured
 *   - 400 on an invalid (non-numeric) installation id
 *   - 403 when no integration record exists for the installationId
 *   - 403 when the integration record exists but belongs to a
 *     DIFFERENT workspace (the critical cross-workspace security assertion)
 *   - 200 with the normalized payload when everything is valid
 *   - 502 when the GitHub API call fails (customer-friendly error)
 *
 * The GitHub API wrapper (`getInstallation`) is mocked — we verify
 * the caching + API shape in the infrastructure unit tests, not here.
 * The CI integrations repo lookup (`findByGitHubInstallationId`) is
 * also mocked. Both mocks are necessary because the route test can't
 * rely on real Mongoose — but the workspace-ownership check IS
 * exercised here against real middleware behavior.
 *
 * NOTE: the workspace-ownership check is the most security-critical
 * assertion in this file. Two tests cover it explicitly:
 *   1. No integration found → 403
 *   2. Integration found but belonging to a different workspace → 403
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
    // Inject workspaceId from the route param — mirrors the real middleware.
    const raw = req.params.workspaceId
    ;(req as unknown as { workspaceId: string }).workspaceId = Array.isArray(raw) ? raw[0] : raw
    next()
  },
  requireWorkspacePermission: (_action: string) => (_req: Request, _res: Response, next: NextFunction) => {
    next()
  },
}))

vi.mock('@server/domain/ci/integrations/index.js', () => ({
  findByGitHubInstallationId: vi.fn(),
}))

vi.mock('@server/infrastructure/github/index.js', () => ({
  isGitHubAppConfigured: vi.fn().mockReturnValue(true),
  getGitHubAppConfig: vi.fn().mockReturnValue({
    appId: '111',
    slug: 'test-app',
    privateKey: 'pem',
    webhookSecret: 'secret',
  }),
  buildInstallUrl: vi.fn(),
  verifyGitHubWebhookSignature: vi.fn(),
  signInstallState: vi.fn(),
  verifyInstallState: vi.fn(),
  getInstallation: vi.fn(),
  // Mocked here so module-load doesn't fail
  // when the route imports it from the index barrel.
  invalidateInstallationCache: vi.fn(),
}))

const { githubWorkspaceScopedRouter } = await import('@server/routes/githubIntegration.js')
import { findByGitHubInstallationId } from '@server/domain/ci/integrations/index.js'
import { isGitHubAppConfigured, getInstallation } from '@server/infrastructure/github/index.js'

// ── Test server setup ────────────────────────────────────────────────

let server: ReturnType<typeof createServer> | null = null
let base = ''

const WORKSPACE_ID = 'ws-abc'
const OTHER_WORKSPACE_ID = 'ws-xyz'

beforeEach(async () => {
  vi.clearAllMocks()
  vi.mocked(isGitHubAppConfigured).mockReturnValue(true)

  const app: Express = express()
  app.use(express.json())
  // Inline middleware that mirrors what the real requireWorkspaceMember
  // does: extract :workspaceId from the path and stamp it onto req so
  // downstream handlers can read `req.workspaceId`. The mock module-
  // level `requireWorkspaceMember` does the same but in a middleware
  // position; here we inject it at mount time instead.
  app.use('/api/workspaces/:workspaceId/github', (req, _res, next) => {
    const raw = req.params.workspaceId
    ;(req as unknown as { workspaceId: string }).workspaceId = Array.isArray(raw) ? raw[0] : raw
    next()
  }, githubWorkspaceScopedRouter)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/workspaces/${WORKSPACE_ID}/github`
})

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = null
  }
})

// ── Tests ─────────────────────────────────────────────────────────────

describe('GET /installations/:installationId/details', () => {
  it('503s when the GitHub App is not configured', async () => {
    vi.mocked(isGitHubAppConfigured).mockReturnValue(false)
    const res = await fetch(`${base}/installations/42/details`)
    expect(res.status).toBe(503)
  })

  it('400s on a non-numeric installation id', async () => {
    const res = await fetch(`${base}/installations/not-a-number/details`)
    expect(res.status).toBe(400)
    expect(findByGitHubInstallationId).not.toHaveBeenCalled()
  })

  it('403s when no integration record exists for the installationId', async () => {
    vi.mocked(findByGitHubInstallationId).mockResolvedValueOnce(null)
    const res = await fetch(`${base}/installations/42/details`)
    expect(res.status).toBe(403)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/not connected/i)
    expect(getInstallation).not.toHaveBeenCalled()
  })

  it('403s when the installationId belongs to a DIFFERENT workspace (cross-workspace block)', async () => {
    // Integration exists in the DB but is owned by a different workspace.
    // This is the critical security assertion: the caller's workspace MUST
    // match the integration's workspace before GitHub data is fetched.
    vi.mocked(findByGitHubInstallationId).mockResolvedValueOnce({
      _id: 'int-1',
      workspaceId: OTHER_WORKSPACE_ID, // ← different workspace
      provider: 'github',
      providerConfig: { installationId: 42 },
    } as unknown as Awaited<ReturnType<typeof findByGitHubInstallationId>>)

    const res = await fetch(`${base}/installations/42/details`)
    expect(res.status).toBe(403)
    // GitHub API MUST NOT have been called.
    expect(getInstallation).not.toHaveBeenCalled()
  })

  it('200s with the normalized account + repo payload when authorized', async () => {
    vi.mocked(findByGitHubInstallationId).mockResolvedValueOnce({
      _id: 'int-1',
      workspaceId: WORKSPACE_ID,
      provider: 'github',
      providerConfig: { installationId: 42 },
    } as unknown as Awaited<ReturnType<typeof findByGitHubInstallationId>>)

    const mockPayload = {
      account: { login: 'acme-corp', avatarUrl: 'https://avatars.example.com/acme', type: 'Organization' as const },
      repos: [
        { owner: 'acme-corp', name: 'frontend', ownerAvatarUrl: 'https://avatars.example.com/acme', htmlUrl: 'https://github.com/acme-corp/frontend' },
      ],
      permissions: {},
    }
    vi.mocked(getInstallation).mockResolvedValueOnce(mockPayload)

    const res = await fetch(`${base}/installations/42/details`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual(mockPayload)
    expect(getInstallation).toHaveBeenCalledWith(42)
  })

  it('502s when the GitHub API call throws (customer-friendly error)', async () => {
    vi.mocked(findByGitHubInstallationId).mockResolvedValueOnce({
      _id: 'int-1',
      workspaceId: WORKSPACE_ID,
      provider: 'github',
      providerConfig: { installationId: 42 },
    } as unknown as Awaited<ReturnType<typeof findByGitHubInstallationId>>)

    vi.mocked(getInstallation).mockRejectedValueOnce(new Error('GitHub API returned 500'))

    const res = await fetch(`${base}/installations/42/details`)
    expect(res.status).toBe(502)
    const body = await res.json() as { error: string }
    // The error message must not expose the raw API error.
    expect(body.error).toMatch(/unable to fetch/i)
    expect(body.error).not.toContain('GitHub API returned 500')
  })

  it('410s when GitHub says the install is gone, so the card can tell it from "unreachable"', async () => {
    vi.mocked(findByGitHubInstallationId).mockResolvedValueOnce({
      _id: 'int-1',
      workspaceId: WORKSPACE_ID,
      provider: 'github',
      providerConfig: { installationId: 42 },
    } as unknown as Awaited<ReturnType<typeof findByGitHubInstallationId>>)
    vi.mocked(getInstallation).mockRejectedValueOnce(Object.assign(new Error('Not Found'), { status: 404 }))

    const res = await fetch(`${base}/installations/42/details`)
    expect(res.status).toBe(410)
    expect(await res.json()).toEqual({ error: 'The GitHub App is no longer installed.', reason: 'not_installed' })
  })
})
