/**
 * Pipeline-ordering test for the deployment_status trigger contract.
 *
 * Per CLAUDE.md "Pipeline-ordering tests for cross-phase contracts":
 * when a PR makes phase B depend on phase A's side effects, an
 * ordering test in the same PR is mandatory. Unit tests of the
 * individual phases will not catch contract regressions.
 *
 * The contract this test pins:
 *
 *   1. Webhook handler arrival → rule matching (`findMatches`) BEFORE
 *      dispatch (`dispatchMatchedRules`). A future refactor must not
 *      dispatch speculatively without a matched rule.
 *   2. The rule matcher receives the canonical FindMatchesInput shape
 *      with `eventType: 'deployment_status'` + `environment` derived
 *      from the payload's `deployment.environment` field.
 *   3. The dispatcher receives a MatchableEvent carrying `environment`
 *      AND `environmentUrl` — the two fields that drive the targetUrl
 *      override + buildMetadata threading downstream.
 *
 * The lifecycle ordering past the dispatch boundary (buildRunRequest →
 * admitRun → runRepo.create → onRunStart → startTestRun → onRunTerminal)
 * is pinned independently in `application/ci/__tests__/triggerDispatcherOrdering.test.ts`.
 * This test pins the EARLIER phase boundary (webhook → matcher →
 * dispatcher) so a regression in either layer surfaces here.
 */
import express, { type Request, type Response as ExpressResponse, type NextFunction, type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHmac } from 'crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Capture an ordered event log across the mocks ──────────────────────
const callLog: string[] = []

const mockFindMatches = vi.fn(async (...args: unknown[]) => {
  callLog.push(`findMatches(${JSON.stringify(args[1])})`)
  return [{ _id: 'rule-1', templateId: 'tpl-1', provider: 'github' }]
})

const mockDispatchMatchedRules = vi.fn(async (...args: unknown[]) => {
  callLog.push(`dispatchMatchedRules(event=${JSON.stringify(args[1])})`)
})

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
  deleteByGitHubInstallationId: vi.fn().mockResolvedValue(1),
  findByGitHubInstallationId: vi.fn().mockResolvedValue({
    _id: 'int-1',
    workspaceId: 'ws-1',
    provider: 'github',
    providerConfig: { installationId: 12345 },
  }),
}))

vi.mock('@server/domain/triggerRules/triggerRuleRepository.js', () => ({
  findMatches: (...a: unknown[]) => mockFindMatches(...a),
}))

vi.mock('@server/application/ci/triggerDispatcher.js', () => ({
  dispatchMatchedRules: (...a: unknown[]) => mockDispatchMatchedRules(...a),
}))

vi.mock('@server/infrastructure/github/githubApiClient.js', () => ({
  getInstallation: vi.fn(),
  listRepositories: vi.fn(),
  invalidateInstallationCache: vi.fn(),
  _caches: {
    get installationCache() { return new Map() },
    clearInstallationCache: vi.fn(),
  },
}))

const router = (await import('@server/routes/githubIntegration.js')).default

const WEBHOOK_SECRET = 'test-webhook-secret'

let app: Express
let serverUrl: string
let close: () => Promise<void>

function signPayload(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
}

beforeEach(async () => {
  callLog.length = 0
  mockFindMatches.mockClear()
  mockDispatchMatchedRules.mockClear()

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
})

afterEach(async () => {
  delete process.env.GITHUB_APP_ID
  delete process.env.GITHUB_APP_SLUG
  delete process.env.GITHUB_APP_PRIVATE_KEY
  delete process.env.GITHUB_APP_WEBHOOK_SECRET
  await close()
})

// ── The pipeline-ordering contract ──────────────────────────────────────

describe('deployment_status pipeline ordering', () => {
  it('webhook arrival → findMatches → dispatchMatchedRules, in that order', async () => {
    const payload = {
      installation: { id: 12345 },
      repository: { full_name: 'acme/checkout' },
      deployment: {
        ref: 'refs/heads/main',
        sha: 'deadbeef1234567890',
        environment: 'Preview',
      },
      deployment_status: {
        state: 'success',
        environment_url: 'https://acme-pr42.preview.acme.com',
      },
    }
    const bodyStr = JSON.stringify(payload)
    const res = await fetch(`${serverUrl}/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'deployment_status',
        'x-hub-signature-256': signPayload(bodyStr, WEBHOOK_SECRET),
      },
      body: bodyStr,
    })
    expect(res.status).toBe(204)

    // dispatchMatchedRules is fire-and-forget — give the microtask a tick
    // to land.
    await new Promise(r => setTimeout(r, 10))

    expect(mockFindMatches).toHaveBeenCalledOnce()
    expect(mockDispatchMatchedRules).toHaveBeenCalledOnce()

    // Order contract: findMatches MUST land in the log before dispatch.
    const idxFind = callLog.findIndex((l) => l.startsWith('findMatches('))
    const idxDispatch = callLog.findIndex((l) => l.startsWith('dispatchMatchedRules('))
    expect(idxFind).toBeGreaterThanOrEqual(0)
    expect(idxDispatch).toBeGreaterThanOrEqual(0)
    expect(idxFind).toBeLessThan(idxDispatch)
  })

  it('findMatches receives FindMatchesInput with eventType=deployment_status + environment from payload', async () => {
    const payload = {
      installation: { id: 12345 },
      repository: { full_name: 'acme/checkout' },
      deployment: {
        ref: 'refs/heads/main',
        sha: 'deadbeef1234567890',
        environment: 'Production',
      },
      deployment_status: {
        state: 'success',
        environment_url: 'https://acme.com',
      },
    }
    const bodyStr = JSON.stringify(payload)
    await fetch(`${serverUrl}/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'deployment_status',
        'x-hub-signature-256': signPayload(bodyStr, WEBHOOK_SECRET),
      },
      body: bodyStr,
    })

    await new Promise(r => setTimeout(r, 10))
    expect(mockFindMatches).toHaveBeenCalledWith('ws-1', {
      provider: 'github',
      repoIdentifier: 'acme/checkout',
      eventType: 'deployment_status',
      environment: 'Production',
    })
  })

  it('dispatchMatchedRules receives MatchableEvent carrying environment + environmentUrl from payload', async () => {
    const payload = {
      installation: { id: 12345 },
      repository: { full_name: 'acme/checkout' },
      deployment: {
        ref: 'refs/heads/main',
        sha: 'deadbeef1234567890',
        environment: 'Preview',
      },
      deployment_status: {
        state: 'success',
        environment_url: 'https://acme-pr42.preview.acme.com',
      },
    }
    const bodyStr = JSON.stringify(payload)
    await fetch(`${serverUrl}/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'deployment_status',
        'x-hub-signature-256': signPayload(bodyStr, WEBHOOK_SECRET),
      },
      body: bodyStr,
    })

    await new Promise(r => setTimeout(r, 10))
    const [rules, event, workspaceId] = mockDispatchMatchedRules.mock.calls[0] as [
      Array<{ _id: string }>,
      Record<string, unknown>,
      string,
    ]
    expect(rules).toHaveLength(1)
    expect(rules[0]?._id).toBe('rule-1')
    expect(workspaceId).toBe('ws-1')
    expect(event).toMatchObject({
      provider: 'github',
      repoIdentifier: 'acme/checkout',
      branch: 'main',
      sha: 'deadbeef1234567890',
      environment: 'Preview',
      environmentUrl: 'https://acme-pr42.preview.acme.com',
    })
  })
})
