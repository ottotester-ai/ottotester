/**
 * /api/integrations/github — install flow + webhook receiver.
 *
 * Mocks the auth middleware, the workspace-permission inputs, and the
 * ciIntegrations repo. The GitHub infrastructure module is NOT mocked
 * — the real signature verification + signed-state functions run,
 * driven by env vars set per test, so the auth/anti-CSRF paths are
 * genuinely exercised. Env vars are snapshotted + restored per test
 * so config never leaks into sibling test files.
 */
import express, { type Request, type Response, type NextFunction, type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHmac } from 'crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    ;(req as unknown as { user: { id: string } }).user = { id: 'u-1' }
    next()
  },
  // The githubIntegration route file now also imports requireWorkspacePermission
  // (used by the workspace-scoped router exported alongside `default`).
  // The install/setup/webhook handlers in this test suite don't exercise
  // that router, so a pass-through is sufficient to prevent the "no
  // export defined" error at module-load time.
  requireWorkspacePermission: (_action: string) => (_req: Request, _res: Response, next: NextFunction) => {
    next()
  },
}))
vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  listOrgsForUser: vi.fn().mockResolvedValue([{ _id: 'org-1', role: 'admin' }]),
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspacesInOrgs: vi.fn().mockResolvedValue([{ _id: 'ws-1', orgId: 'org-1' }]),
}))
vi.mock('@server/application/access/index.js', () => ({
  resolveWorkspaceRolesForUser: vi.fn().mockResolvedValue({ 'ws-1': 'admin' }),
}))
const connectThroughSource = vi.hoisted(() => vi.fn())
vi.mock('@server/application/issueTracking/index.js', () => ({
  connectThroughSource: (...a: unknown[]) => connectThroughSource(...a),
}))
vi.mock('@server/domain/ci/integrations/index.js', () => ({
  upsertGitHubInstallation: vi.fn().mockResolvedValue({}),
  deleteByGitHubInstallationId: vi.fn().mockResolvedValue(1),
  findByGitHubInstallationId: vi.fn().mockResolvedValue(null),
  findOneByWorkspaceAndProvider: vi.fn().mockResolvedValue(null),
}))

// Mock the triggerDispatcher at the module boundary so the new
// `check_run.requested_action` branch can assert dispatch without
// invoking the real builder + orchestrator graph.
vi.mock('@server/application/ci/triggerDispatcher.js', () => ({
  dispatchMatchedRules: vi.fn().mockResolvedValue(undefined),
  dispatchRerunFromCheckRun: vi.fn().mockResolvedValue(undefined),
}))

// Mock the runRepository's externalCheckRunId resolver so the
// `check_run.requested_action` branch can drive resolution without
// a live Mongo. Other exports from this module are not consumed by
// the webhook router; we stub them as `vi.fn()` to avoid load errors
// from the barrel re-export shape.
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunByExternalCheckRunId: vi.fn().mockResolvedValue(null),
}))

// Mock the trigger-rule repository — the push and pull_request
// branches call `findMatches`. We don't drive those branches in the
// new check_run tests but the mock prevents a real Mongo call if
// future test cases extend coverage.
vi.mock('@server/domain/triggerRules/triggerRuleRepository.js', () => ({
  findMatches: vi.fn().mockResolvedValue([]),
}))

// Mock only the Octokit-dependent part of the github infrastructure:
// `githubApiClient.js` imports `@octokit/rest` and `@octokit/auth-app`
// which live in the docker container's node_modules (not on the host).
// By mocking that sub-module, the `index.ts` re-export barrel can still
// import the pure-crypto modules (installState, webhookSignature,
// githubAppConfig) without triggering the Octokit import chain.
//
// `invalidateInstallationCache` is stubbed as `vi.fn()` so the
// installation_repositories webhook tests can assert it was called.
vi.mock('@server/infrastructure/github/githubApiClient.js', () => ({
  getInstallation: vi.fn(),
  getInstallationOctokit: vi.fn(),
  listRepositories: vi.fn(),
  invalidateInstallationCache: vi.fn(),
  createCheckRun: vi.fn(),
  updateCheckRun: vi.fn(),
  _caches: {
    get installationCache() { return new Map() },
    clearInstallationCache: vi.fn(),
  },
}))

const router = (await import('@server/routes/githubIntegration.js')).default
import { resolveWorkspaceRolesForUser } from '@server/application/access/index.js'
import {
  upsertGitHubInstallation,
  deleteByGitHubInstallationId,
  findByGitHubInstallationId,
} from '@server/domain/ci/integrations/index.js'
import { signInstallState, verifyInstallState } from '@server/infrastructure/github/index.js'
import { invalidateInstallationCache } from '@server/infrastructure/github/githubApiClient.js'
import { dispatchRerunFromCheckRun } from '@server/application/ci/triggerDispatcher.js'
import { findRunByExternalCheckRunId } from '@server/domain/testRuns/runRepository.js'

const WEBHOOK_SECRET = 'test-webhook-secret'
const ENV_KEYS = [
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
  'FRONTEND_URL',
] as const

let server: ReturnType<typeof createServer> | null = null
let base = ''
const savedEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  vi.clearAllMocks()
  vi.mocked(resolveWorkspaceRolesForUser).mockResolvedValue({ 'ws-1': 'admin' })
  vi.mocked(deleteByGitHubInstallationId).mockResolvedValue(1)

  // Snapshot then set — restored in afterEach so config doesn't leak
  // into other test files sharing this Vitest worker.
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  process.env.GITHUB_APP_ID = '3775992'
  process.env.GITHUB_APP_SLUG = 'ottotester-dev'
  process.env.GITHUB_APP_PRIVATE_KEY = Buffer.from('pem').toString('base64')
  process.env.GITHUB_APP_WEBHOOK_SECRET = WEBHOOK_SECRET
  process.env.FRONTEND_URL = 'http://localhost:9999'

  const app: Express = express()
  app.use('/api/integrations/github', router)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/integrations/github`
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

function disableGitHubApp() {
  delete process.env.GITHUB_APP_ID
  delete process.env.GITHUB_APP_SLUG
  delete process.env.GITHUB_APP_PRIVATE_KEY
  delete process.env.GITHUB_APP_WEBHOOK_SECRET
}

describe('GET /install', () => {
  // Every failure branch 302s back to the integrations
  // settings tab (or the workspace-less fallback) with a status code
  // the frontend surfaces as a banner — never a plain-text 4xx/5xx.
  it('redirects with error-not-configured when the GitHub App is not configured', async () => {
    disableGitHubApp()
    const res = await fetch(`${base}/install?workspaceId=ws-1`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc).toContain('/workspaces/ws-1/settings')
    expect(loc).toContain('github=error-not-configured')
  })

  it('redirects to the fallback landing when workspaceId is missing', async () => {
    const res = await fetch(`${base}/install`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc).toContain('/integrations-error?code=error-unknown')
  })

  it('redirects with error-missing-permission when caller lacks ciIntegrations.write', async () => {
    vi.mocked(resolveWorkspaceRolesForUser).mockResolvedValueOnce({ 'ws-1': 'tester' })
    const res = await fetch(`${base}/install?workspaceId=ws-1`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc).toContain('/workspaces/ws-1/settings')
    expect(loc).toContain('github=error-missing-permission')
  })

  it('302s to GitHub with a signed state token bound to the workspace + user', async () => {
    const res = await fetch(`${base}/install?workspaceId=ws-1`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    const loc = new URL(res.headers.get('location') ?? '')
    expect(loc.hostname).toBe('github.com')
    expect(loc.pathname).toBe('/apps/ottotester-dev/installations/new')
    // `state` is a signed token, not the raw workspace id — it must
    // verify back to the workspace + the initiating user.
    const state = loc.searchParams.get('state') ?? ''
    expect(state).not.toBe('ws-1')
    expect(verifyInstallState(state, WEBHOOK_SECRET)).toEqual({
      workspaceId: 'ws-1',
      userId: 'u-1',
    })
  })
})

describe('GET /setup', () => {
  /** A valid signed state for ws-1, initiated by the mocked user u-1. */
  function validState(): string {
    return signInstallState('ws-1', 'u-1', WEBHOOK_SECRET)
  }

  // Every failure branch redirects with a coded status the
  // frontend surfaces as a contextual banner. The HTTP status is
  // always 302 — assertions below cover both the redirect target and
  // the embedded status code.
  it('redirects with error-not-configured when the GitHub App is not configured', async () => {
    disableGitHubApp()
    const res = await fetch(
      `${base}/setup?state=${validState()}&installation_id=99`,
      { redirect: 'manual' },
    )
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    // The peek recovers the workspaceId from the unverified state body
    // so the redirect can scope to a workspace banner.
    expect(loc).toContain('/workspaces/ws-1/settings')
    expect(loc).toContain('github=error-not-configured')
    expect(upsertGitHubInstallation).not.toHaveBeenCalled()
  })

  it('redirects with error-expired-state on a forged / unsigned token (no workspaceId peekable)', async () => {
    const res = await fetch(`${base}/setup?state=ws-1&installation_id=99`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    // Garbage state body — peek fails, fall back to the generic landing.
    expect(loc).toContain('/integrations-error?code=error-expired-state')
    expect(upsertGitHubInstallation).not.toHaveBeenCalled()
  })

  it('redirects with error-expired-state and recovers the workspace from an expired token', async () => {
    // Mint a state with the real signer then advance the clock past
    // the 10-minute TTL — signature is valid, expiry is not, so the
    // peek STILL recovers the workspaceId for a friendly redirect.
    const validBeforeExpiry = signInstallState('ws-1', 'u-1', WEBHOOK_SECRET)
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + 11 * 60 * 1000)
    try {
      const res = await fetch(
        `${base}/setup?state=${validBeforeExpiry}&installation_id=99`,
        { redirect: 'manual' },
      )
      expect(res.status).toBe(302)
      const loc = res.headers.get('location') ?? ''
      expect(loc).toContain('/workspaces/ws-1/settings')
      expect(loc).toContain('github=error-expired-state')
    } finally {
      vi.useRealTimers()
    }
  })

  it('redirects with error-user-mismatch when the state was started by a different user', async () => {
    // requireSession injects u-1; this state is bound to u-2.
    const other = signInstallState('ws-1', 'u-2', WEBHOOK_SECRET)
    const res = await fetch(`${base}/setup?state=${other}&installation_id=99`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc).toContain('/workspaces/ws-1/settings')
    expect(loc).toContain('github=error-user-mismatch')
    expect(upsertGitHubInstallation).not.toHaveBeenCalled()
  })

  it('redirects with error-missing-permission when the caller lacks permission on the workspace', async () => {
    vi.mocked(resolveWorkspaceRolesForUser).mockResolvedValueOnce({})
    const res = await fetch(`${base}/setup?state=${validState()}&installation_id=99`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc).toContain('/workspaces/ws-1/settings')
    expect(loc).toContain('github=error-missing-permission')
    expect(upsertGitHubInstallation).not.toHaveBeenCalled()
  })

  it('redirects with error-installation-missing when installation_id is missing/invalid', async () => {
    const res = await fetch(`${base}/setup?state=${validState()}&installation_id=abc`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location') ?? '').toContain('github=error-installation-missing')
    expect(upsertGitHubInstallation).not.toHaveBeenCalled()
  })

  it('redirects with error-unknown when the install upsert throws', async () => {
    vi.mocked(upsertGitHubInstallation).mockRejectedValueOnce(new Error('db down'))
    const res = await fetch(
      `${base}/setup?state=${validState()}&installation_id=99`,
      { redirect: 'manual' },
    )
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc).toContain('/workspaces/ws-1/settings')
    expect(loc).toContain('github=error-unknown')
  })

  it('binds the installation to the workspace and redirects back to Settings', async () => {
    connectThroughSource.mockResolvedValue([{ provider: 'github', outcome: { status: 'created' } }])
    const res = await fetch(`${base}/setup?state=${validState()}&installation_id=99`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(upsertGitHubInstallation).toHaveBeenCalledWith('ws-1', { installationId: 99 })
    // One install connects everything: the trackers that sign in through it.
    expect(connectThroughSource).toHaveBeenCalledWith('ws-1', 'workspace-github-app')
    const loc = res.headers.get('location') ?? ''
    expect(loc).toContain('/workspaces/ws-1/settings')
    expect(loc).toContain('github=connected')
  })

  it('still lands as connected when connecting the trackers fails, and logs no error detail', async () => {
    const secretish = new Error('token ghs_SECRET in https://api.github.com/x?code=abc')
    connectThroughSource.mockRejectedValue(secretish)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const res = await fetch(`${base}/setup?state=${validState()}&installation_id=99`, { redirect: 'manual' })
      expect(res.status).toBe(302)
      expect(res.headers.get('location') ?? '').toContain('github=connected')
      const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n')
      expect(logged).toContain('[github] /setup could not connect issues')
      expect(logged).not.toContain('ghs_SECRET')
      expect(logged).not.toContain('code=abc')
    } finally {
      warn.mockRestore()
    }
  })

  it('logs a tracker left unconnected by its outcome only', async () => {
    connectThroughSource.mockResolvedValue([
      { provider: 'github', outcome: { status: 'invalid', validation: { ok: false, reason: 'missing_permission', message: 'raw GitHub text' } } },
    ])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await fetch(`${base}/setup?state=${validState()}&installation_id=99`, { redirect: 'manual' })
      const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n')
      expect(logged).toContain('[github] /setup left github issues unconnected: invalid')
      expect(logged).not.toContain('raw GitHub text')
    } finally {
      warn.mockRestore()
    }
  })

  it('emits the `tab=workspace.integrations` slug — not the retired `workspace.ci-cd` slug', async () => {
    // The success redirect's tab key is the load-bearing slug the
    // frontend Settings index reads to route the operator to the
    // right tab. The slug was once briefly renamed to
    // `workspace.ci-cd`; a later consolidation restored
    // `workspace.integrations` as canonical. Legacy callbacks emitted
    // before this ship still land correctly via the `workspace/ci-cd`
    // → `workspace/integrations` route alias + the Settings index's
    // back-compat regex, but freshly-minted callbacks use the new
    // slug directly so they skip the redirect hop.
    const res = await fetch(
      `${base}/setup?state=${validState()}&installation_id=99`,
      { redirect: 'manual' },
    )
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc).toContain('tab=workspace.integrations')
    expect(loc).not.toContain('tab=workspace.ci-cd')
  })
})

describe('POST /webhook', () => {
  function signed(bodyObj: unknown, event: string, secret = WEBHOOK_SECRET) {
    const body = JSON.stringify(bodyObj)
    const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex')
    return fetch(`${base}/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-hub-signature-256': sig,
      },
      body,
    })
  }

  it('503s when the GitHub App is not configured', async () => {
    disableGitHubApp()
    const res = await signed({ action: 'deleted' }, 'installation')
    expect(res.status).toBe(503)
  })

  it('401s on an invalid signature', async () => {
    const res = await signed({ action: 'deleted', installation: { id: 99 } }, 'installation', 'wrong-secret')
    expect(res.status).toBe(401)
    expect(deleteByGitHubInstallationId).not.toHaveBeenCalled()
  })

  it('removes integrations on a valid installation.deleted event', async () => {
    const res = await signed({ action: 'deleted', installation: { id: 99 } }, 'installation')
    expect(res.status).toBe(204)
    expect(deleteByGitHubInstallationId).toHaveBeenCalledWith(99)
  })

  it('returns 500 so GitHub retries when the uninstall delete fails', async () => {
    vi.mocked(deleteByGitHubInstallationId).mockRejectedValueOnce(new Error('db down'))
    const res = await signed({ action: 'deleted', installation: { id: 99 } }, 'installation')
    expect(res.status).toBe(500)
  })

  it('acknowledges (204) but ignores events it does not handle', async () => {
    const res = await signed({ action: 'created', installation: { id: 99 } }, 'installation')
    expect(res.status).toBe(204)
    expect(deleteByGitHubInstallationId).not.toHaveBeenCalled()
  })

  describe('installation_repositories events', () => {
    it('evicts the cache on installation_repositories.added', async () => {
      const payload = {
        action: 'added',
        installation: { id: 42 },
        repositories_added: [{ id: 1, name: 'new-repo', full_name: 'acme/new-repo' }],
        repositories_removed: [],
      }
      const res = await signed(payload, 'installation_repositories')
      expect(res.status).toBe(204)
      expect(invalidateInstallationCache).toHaveBeenCalledWith(42)
      // DB should NOT be touched — this is cache eviction only.
      expect(deleteByGitHubInstallationId).not.toHaveBeenCalled()
    })

    it('evicts the cache on installation_repositories.removed', async () => {
      const payload = {
        action: 'removed',
        installation: { id: 77 },
        repositories_added: [],
        repositories_removed: [{ id: 5, name: 'old-repo', full_name: 'acme/old-repo' }],
      }
      const res = await signed(payload, 'installation_repositories')
      expect(res.status).toBe(204)
      expect(invalidateInstallationCache).toHaveBeenCalledWith(77)
    })

    it('does not crash and returns 204 when installation.id is missing', async () => {
      // Malformed payload — no installation object.
      const payload = {
        action: 'added',
        repositories_added: [],
        repositories_removed: [],
      }
      const res = await signed(payload, 'installation_repositories')
      // Must still acknowledge, not crash — a missing id simply means
      // we can't evict anything; we ack so GitHub doesn't retry.
      expect(res.status).toBe(204)
      expect(invalidateInstallationCache).not.toHaveBeenCalled()
    })

    it('rejects a tampered signature even for installation_repositories events', async () => {
      const payload = {
        action: 'added',
        installation: { id: 42 },
        repositories_added: [],
        repositories_removed: [],
      }
      const res = await signed(payload, 'installation_repositories', 'wrong-secret')
      expect(res.status).toBe(401)
      expect(invalidateInstallationCache).not.toHaveBeenCalled()
    })
  })

  // ── check_run.requested_action ─────────────────────────────────────────
  //
  // The webhook branch resolves the originating OttoTester run from the
  // delivered Check Run id, validates the installation→workspace binding,
  // then dispatches an operator-initiated re-run via the dispatcher's
  // `dispatchRerunFromCheckRun` helper. Every failure case acknowledges
  // 204 (we never want GitHub to retry an operator click).
  describe('check_run.requested_action events', () => {
    /** Stable mock identifier values matching the constants the reporter
     * stamps. Hardcoded here so the test pins the wire-format contract
     * GitHub will echo back. */
    const RERUN_FAILED = 'rerun-failed'
    const RERUN_ALL = 'rerun-all'

    function checkRunPayload(over: {
      checkRunId?: number
      installationId?: number
      identifier?: string
    } = {}) {
      return {
        action: 'requested_action',
        installation: { id: over.installationId ?? 42 },
        check_run: { id: over.checkRunId ?? 12345 },
        requested_action: { identifier: over.identifier ?? RERUN_FAILED },
      }
    }

    it('dispatches a failed-only re-run when the operator clicked the failed-only action', async () => {
      vi.mocked(findRunByExternalCheckRunId).mockResolvedValueOnce({
        runId: 'run-orig',
        workspaceId: 'ws-1',
        templateId: 'tpl-1',
      })
      vi.mocked(findByGitHubInstallationId).mockResolvedValueOnce({
        _id: 'i-gh', workspaceId: 'ws-1',
      } as never)
      const res = await signed(checkRunPayload({ identifier: RERUN_FAILED }), 'check_run')
      expect(res.status).toBe(204)
      expect(dispatchRerunFromCheckRun).toHaveBeenCalledWith('run-orig', 'failed-only')
    })

    it('dispatches an all re-run when the operator clicked the all action', async () => {
      vi.mocked(findRunByExternalCheckRunId).mockResolvedValueOnce({
        runId: 'run-orig', workspaceId: 'ws-1', templateId: 'tpl-1',
      })
      vi.mocked(findByGitHubInstallationId).mockResolvedValueOnce({
        _id: 'i-gh', workspaceId: 'ws-1',
      } as never)
      const res = await signed(checkRunPayload({ identifier: RERUN_ALL }), 'check_run')
      expect(res.status).toBe(204)
      expect(dispatchRerunFromCheckRun).toHaveBeenCalledWith('run-orig', 'all')
    })

    it('204s without dispatching when the identifier is unknown', async () => {
      vi.mocked(findRunByExternalCheckRunId).mockResolvedValueOnce({
        runId: 'run-orig', workspaceId: 'ws-1', templateId: 'tpl-1',
      })
      const res = await signed(checkRunPayload({ identifier: 'rerun-future-mode' }), 'check_run')
      expect(res.status).toBe(204)
      expect(dispatchRerunFromCheckRun).not.toHaveBeenCalled()
    })

    it('204s without dispatching when no run matches the Check Run id', async () => {
      vi.mocked(findRunByExternalCheckRunId).mockResolvedValueOnce(null)
      const res = await signed(checkRunPayload(), 'check_run')
      expect(res.status).toBe(204)
      expect(dispatchRerunFromCheckRun).not.toHaveBeenCalled()
    })

    it('204s without dispatching when installation.id is missing', async () => {
      const payload = checkRunPayload()
      delete (payload as { installation?: unknown }).installation
      const res = await signed(payload, 'check_run')
      expect(res.status).toBe(204)
      expect(dispatchRerunFromCheckRun).not.toHaveBeenCalled()
    })

    it('204s without dispatching when check_run.id is missing', async () => {
      const payload = checkRunPayload()
      ;(payload as { check_run?: unknown }).check_run = {}
      const res = await signed(payload, 'check_run')
      expect(res.status).toBe(204)
      expect(dispatchRerunFromCheckRun).not.toHaveBeenCalled()
    })

    it('204s without dispatching when the installation does not match the run workspace', async () => {
      vi.mocked(findRunByExternalCheckRunId).mockResolvedValueOnce({
        runId: 'run-orig', workspaceId: 'ws-A', templateId: 'tpl-1',
      })
      vi.mocked(findByGitHubInstallationId).mockResolvedValueOnce({
        _id: 'i-gh', workspaceId: 'ws-B',
      } as never)
      const res = await signed(checkRunPayload(), 'check_run')
      expect(res.status).toBe(204)
      expect(dispatchRerunFromCheckRun).not.toHaveBeenCalled()
    })

    it('204s on a tampered signature without dispatching', async () => {
      const res = await signed(checkRunPayload(), 'check_run', 'wrong-secret')
      expect(res.status).toBe(401)
      expect(dispatchRerunFromCheckRun).not.toHaveBeenCalled()
    })
  })
})
