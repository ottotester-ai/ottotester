/**
 * GitHub webhook — deployment_status trigger-rule dispatch.
 *
 * Tests the deployment_status branch on the existing POST /webhook route
 * after the push and pull_request branches retired. Covers:
 *
 *   - HMAC signature failure → 401
 *   - Malformed JSON body → 400
 *   - Successful deploy → findMatches called with normalized input →
 *     dispatchMatchedRules called with MatchableEvent carrying
 *     environment + environmentUrl + sha + branch
 *   - Pending / in_progress / failure / error states → 204 ignored
 *     (filtered at handler level before reaching rule matching)
 *   - Missing installation.id → 400
 *   - Missing repository.full_name → 400
 *   - Missing deployment.sha / deployment.ref / deployment.environment → 400
 *   - Missing deployment_status.environment_url → 400
 *   - Unrecognized events (push / pull_request / etc.) → 204 ignored
 *
 * Architecture note: `findMatches` and `dispatchMatchedRules` are both
 * mocked so this test is purely about the webhook handler's field
 * extraction + routing logic. The rule-matching and dispatch logic are
 * exercised independently in their own test files.
 */
import express, { type Request, type Response as ExpressResponse, type NextFunction, type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHmac } from 'crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Mocks ──────────────────────────────────────────────────────

const mockFindMatches = vi.fn()
const mockDispatchMatchedRules = vi.fn()
const mockFindByGitHubInstallationId = vi.fn()
const mockDeleteByGitHubInstallationId = vi.fn()

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (_req: Request, _res: ExpressResponse, next: NextFunction) => next(),
  requireWorkspacePermission: () => (_req: Request, _res: ExpressResponse, next: NextFunction) => next(),
}))
vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  listOrgsForUser: vi.fn().mockResolvedValue([]),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspacesInOrgs: vi.fn().mockResolvedValue([]),
}))
vi.mock('@server/application/access/index.js', () => ({
  resolveWorkspaceRolesForUser: vi.fn().mockResolvedValue({}),
}))

vi.mock('@server/domain/ci/integrations/index.js', () => ({
  upsertGitHubInstallation: vi.fn().mockResolvedValue({}),
  deleteByGitHubInstallationId: (...a: unknown[]) => mockDeleteByGitHubInstallationId(...a),
  findByGitHubInstallationId: (...a: unknown[]) => mockFindByGitHubInstallationId(...a),
}))

vi.mock('@server/domain/triggerRules/triggerRuleRepository.js', () => ({
  findMatches: (...a: unknown[]) => mockFindMatches(...a),
}))

vi.mock('@server/application/ci/triggerDispatcher.js', () => ({
  dispatchMatchedRules: (...a: unknown[]) => mockDispatchMatchedRules(...a),
}))

// Mock only the Octokit-dependent part of the github infrastructure.
vi.mock('@server/infrastructure/github/githubApiClient.js', () => ({
  getInstallation: vi.fn(),
  listRepositories: vi.fn(),
  invalidateInstallationCache: vi.fn(),
  _caches: {
    get installationCache() { return new Map() },
    clearInstallationCache: vi.fn(),
  },
}))

// Import AFTER mocks
const router = (await import('@server/routes/githubIntegration.js')).default

const WEBHOOK_SECRET = 'test-webhook-secret'
const ENV_KEYS = [
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
]

function signPayload(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
}

// ── Test server setup ──────────────────────────────────────────

let app: Express
let serverUrl: string
let close: () => Promise<void>

beforeEach(async () => {
  // Set GitHub App env vars so the route doesn't bail with 503.
  process.env.GITHUB_APP_ID = '123'
  process.env.GITHUB_APP_SLUG = 'test-app'
  process.env.GITHUB_APP_PRIVATE_KEY = '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----'
  process.env.GITHUB_APP_WEBHOOK_SECRET = WEBHOOK_SECRET

  app = express()
  app.use('/api/integrations/github', router)
  const server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/integrations/github`
  close = () => new Promise<void>(r => server.close(() => r()))

  // Happy-path defaults for the trigger-rule path
  mockFindByGitHubInstallationId.mockResolvedValue({
    _id: 'int-1',
    workspaceId: 'ws-1',
    provider: 'github',
    providerConfig: { installationId: 12345 },
  })
  mockFindMatches.mockResolvedValue([])
  mockDispatchMatchedRules.mockResolvedValue(undefined)
  mockDeleteByGitHubInstallationId.mockResolvedValue(1)
})

afterEach(async () => {
  ENV_KEYS.forEach(k => delete process.env[k])
  mockFindMatches.mockReset()
  mockDispatchMatchedRules.mockReset()
  mockFindByGitHubInstallationId.mockReset()
  await close()
})

// ── Helpers ────────────────────────────────────────────────────

async function postWebhook(eventType: string, body: unknown, overrideSignature?: string): Promise<Response> {
  const bodyStr = JSON.stringify(body)
  const sig = overrideSignature ?? signPayload(bodyStr, WEBHOOK_SECRET)
  return fetch(`${serverUrl}/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': eventType,
      'x-hub-signature-256': sig,
    },
    body: bodyStr,
  })
}

function buildDeploymentStatusPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    installation: { id: 12345 },
    repository: { full_name: 'acme/checkout' },
    deployment: {
      ref: 'refs/heads/main',
      sha: 'abc1234567890',
      environment: 'Preview',
    },
    deployment_status: {
      state: 'success',
      environment_url: 'https://acme-checkout-pr42.preview.acme.com',
    },
    ...overrides,
  }
}

// ── Signature validation (applies to all events) ───────────────

describe('HMAC signature validation', () => {
  it('returns 401 when signature is invalid', async () => {
    const res = await postWebhook('deployment_status', buildDeploymentStatusPayload(), 'sha256=invalid')
    expect(res.status).toBe(401)
    const body = await res.json() as { error: string }
    expect(body.error).toBe('invalid signature')
  })

  it('returns 400 when JSON is malformed (valid signature over malformed body)', async () => {
    const badBody = '{ not-json'
    const sig = signPayload(badBody, WEBHOOK_SECRET)
    const res = await fetch(`${serverUrl}/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-github-event': 'deployment_status',
        'x-hub-signature-256': sig,
      },
      body: badBody,
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { error: string }
    expect(body.error).toContain('malformed JSON')
  })
})

// ── deployment_status event ────────────────────────────────────

describe('deployment_status event — success state', () => {
  it('returns 204 when no rules match', async () => {
    mockFindMatches.mockResolvedValue([])
    const res = await postWebhook('deployment_status', buildDeploymentStatusPayload())
    expect(res.status).toBe(204)
    expect(mockDispatchMatchedRules).not.toHaveBeenCalled()
  })

  it('calls findMatches with the canonical provider-agnostic input', async () => {
    mockFindMatches.mockResolvedValue([])
    await postWebhook('deployment_status', buildDeploymentStatusPayload())

    expect(mockFindMatches).toHaveBeenCalledWith('ws-1', {
      provider: 'github',
      repoIdentifier: 'acme/checkout',
      eventType: 'deployment_status',
      environment: 'Preview',
    })
  })

  it('strips refs/heads/ prefix from deployment.ref when present', async () => {
    const fakeRule = { _id: 'rule-1', templateId: 'tpl-1', provider: 'github' }
    mockFindMatches.mockResolvedValue([fakeRule])
    await postWebhook('deployment_status', buildDeploymentStatusPayload({
      deployment: {
        ref: 'refs/heads/release/1.2',
        sha: 'abc1234567890',
        environment: 'Production',
      },
    }))

    await new Promise(r => setTimeout(r, 10))
    expect(mockDispatchMatchedRules).toHaveBeenCalledWith(
      [fakeRule],
      expect.objectContaining({ branch: 'release/1.2' }),
      'ws-1',
    )
  })

  it('accepts a bare branch ref (no refs/heads/ prefix)', async () => {
    const fakeRule = { _id: 'rule-1', templateId: 'tpl-1', provider: 'github' }
    mockFindMatches.mockResolvedValue([fakeRule])
    await postWebhook('deployment_status', buildDeploymentStatusPayload({
      deployment: {
        ref: 'main',
        sha: 'abc1234567890',
        environment: 'Preview',
      },
    }))

    await new Promise(r => setTimeout(r, 10))
    expect(mockDispatchMatchedRules).toHaveBeenCalledWith(
      [fakeRule],
      expect.objectContaining({ branch: 'main' }),
      'ws-1',
    )
  })

  it('dispatches with environment + environmentUrl on the MatchableEvent', async () => {
    const fakeRule = { _id: 'rule-dep', templateId: 'tpl-1', provider: 'github' }
    mockFindMatches.mockResolvedValue([fakeRule])
    await postWebhook('deployment_status', buildDeploymentStatusPayload())

    await new Promise(r => setTimeout(r, 10))
    expect(mockDispatchMatchedRules).toHaveBeenCalledWith(
      [fakeRule],
      expect.objectContaining({
        provider: 'github',
        repoIdentifier: 'acme/checkout',
        branch: 'main',
        sha: 'abc1234567890',
        environment: 'Preview',
        environmentUrl: 'https://acme-checkout-pr42.preview.acme.com',
      }),
      'ws-1',
    )
  })

  it('returns 204 when installation resolves to no workspace (no rules can match)', async () => {
    mockFindByGitHubInstallationId.mockResolvedValue(null)
    const res = await postWebhook('deployment_status', buildDeploymentStatusPayload())
    expect(res.status).toBe(204)
    expect(mockFindMatches).not.toHaveBeenCalled()
  })
})

describe('deployment_status event — non-success states', () => {
  it('returns 204 and does NOT dispatch for state=pending', async () => {
    const payload = buildDeploymentStatusPayload({
      deployment_status: {
        state: 'pending',
        environment_url: 'https://preview.example.com',
      },
    })
    const res = await postWebhook('deployment_status', payload)
    expect(res.status).toBe(204)
    expect(mockFindMatches).not.toHaveBeenCalled()
    expect(mockDispatchMatchedRules).not.toHaveBeenCalled()
  })

  it('returns 204 and does NOT dispatch for state=in_progress', async () => {
    const payload = buildDeploymentStatusPayload({
      deployment_status: {
        state: 'in_progress',
        environment_url: 'https://preview.example.com',
      },
    })
    const res = await postWebhook('deployment_status', payload)
    expect(res.status).toBe(204)
    expect(mockFindMatches).not.toHaveBeenCalled()
    expect(mockDispatchMatchedRules).not.toHaveBeenCalled()
  })

  it('returns 204 and does NOT dispatch for state=failure', async () => {
    const payload = buildDeploymentStatusPayload({
      deployment_status: {
        state: 'failure',
        environment_url: 'https://preview.example.com',
      },
    })
    const res = await postWebhook('deployment_status', payload)
    expect(res.status).toBe(204)
    expect(mockFindMatches).not.toHaveBeenCalled()
    expect(mockDispatchMatchedRules).not.toHaveBeenCalled()
  })

  it('returns 204 and does NOT dispatch for state=error', async () => {
    const payload = buildDeploymentStatusPayload({
      deployment_status: {
        state: 'error',
        environment_url: 'https://preview.example.com',
      },
    })
    const res = await postWebhook('deployment_status', payload)
    expect(res.status).toBe(204)
    expect(mockFindMatches).not.toHaveBeenCalled()
    expect(mockDispatchMatchedRules).not.toHaveBeenCalled()
  })
})

describe('deployment_status event — payload validation', () => {
  it('returns 400 when installation.id is missing', async () => {
    const payload = buildDeploymentStatusPayload()
    delete (payload as Record<string, unknown>).installation
    const res = await postWebhook('deployment_status', payload)
    expect(res.status).toBe(400)
    const body = await res.json() as { error: string }
    expect(body.error).toContain('installation.id')
  })

  it('returns 400 when repository.full_name is missing', async () => {
    const payload = buildDeploymentStatusPayload()
    delete (payload.repository as Record<string, unknown>).full_name
    const res = await postWebhook('deployment_status', payload)
    expect(res.status).toBe(400)
  })

  it('returns 400 when deployment.sha is missing', async () => {
    const payload = buildDeploymentStatusPayload()
    delete (payload.deployment as Record<string, unknown>).sha
    const res = await postWebhook('deployment_status', payload)
    expect(res.status).toBe(400)
  })

  it('returns 400 when deployment.ref is missing', async () => {
    const payload = buildDeploymentStatusPayload()
    delete (payload.deployment as Record<string, unknown>).ref
    const res = await postWebhook('deployment_status', payload)
    expect(res.status).toBe(400)
  })

  it('accepts a payload with no deployment.environment (GitHub default is null)', async () => {
    // Per Copilot review: GitHub's deployments API defaults
    // `deployment.environment` to null, so some valid `deployment_status`
    // payloads omit it. The handler treats it as optional; the matcher's
    // environment filter naturally excludes rules requiring an
    // environment when the event has none.
    const payload = buildDeploymentStatusPayload()
    delete (payload.deployment as Record<string, unknown>).environment
    const res = await postWebhook('deployment_status', payload)
    expect(res.status).toBe(204)
    expect(mockFindMatches).toHaveBeenCalledWith('ws-1', {
      provider: 'github',
      repoIdentifier: 'acme/checkout',
      eventType: 'deployment_status',
      // environment intentionally absent — matched against rules' env filters
      // by the in-process matcher (rules with env: 'Preview' won't match).
    })
  })

  it('accepts a payload with deployment.environment === null', async () => {
    const payload = buildDeploymentStatusPayload({
      deployment: {
        ref: 'refs/heads/main',
        sha: 'abc1234567890',
        environment: null,
      },
    })
    const res = await postWebhook('deployment_status', payload)
    expect(res.status).toBe(204)
    expect(mockFindMatches).toHaveBeenCalledWith('ws-1', {
      provider: 'github',
      repoIdentifier: 'acme/checkout',
      eventType: 'deployment_status',
    })
  })

  it('returns 400 when deployment_status.environment_url is missing', async () => {
    const payload = buildDeploymentStatusPayload()
    delete (payload.deployment_status as Record<string, unknown>).environment_url
    const res = await postWebhook('deployment_status', payload)
    expect(res.status).toBe(400)
  })
})

// ── Unrecognized events ────────────────────────────────────────

describe('unrecognized events', () => {
  it('returns 204 for push (retired)', async () => {
    const res = await postWebhook('push', { installation: { id: 12345 }, ref: 'refs/heads/main' })
    expect(res.status).toBe(204)
    expect(mockFindMatches).not.toHaveBeenCalled()
  })

  it('returns 204 for pull_request (retired)', async () => {
    const res = await postWebhook('pull_request', { installation: { id: 12345 }, action: 'opened' })
    expect(res.status).toBe(204)
    expect(mockFindMatches).not.toHaveBeenCalled()
  })

  it('returns 204 for unrecognized event type', async () => {
    const res = await postWebhook('check_suite', { action: 'completed', installation: { id: 12345 } })
    expect(res.status).toBe(204)
    expect(mockFindMatches).not.toHaveBeenCalled()
  })
})
