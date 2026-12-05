/**
 * /api/applications/:id/integrations — per-app GitHub + Slack
 * binding routes.
 *
 * Pins the wiring contracts the route layer establishes:
 *
 *   - **GET** returns the bindings, the workspace's available repos
 *     and channels (the picker source), AND the per-variant oversight
 *     breakdown ("Variants with trigger rules" / "Variants with
 *     channel overrides"). Variants with zero downstream rules are
 *     INCLUDED in the oversight rows with `count: 0` so the UI can
 *     render the muted "Configure →" row.
 *   - **GET** surfaces an empty `{ connected: false }` shape on the
 *     provider side when the workspace has no GitHub install OR no
 *     Slack install — the frontend renders the disabled-picker empty
 *     state pointing at workspace settings.
 *   - **GET** still returns 200 with the rest of the response when a
 *     provider fetch fails — the failing provider's section carries
 *     an `error` string while the other one stays healthy.
 *   - **PATCH** accepts partial bindings (`github` only, `slack`
 *     only, or both), validates the `defaultEventSubscriptions` enum,
 *     and 400s on invalid input.
 *   - **PATCH** 404s when the app doesn't exist in the workspace —
 *     no cross-tenant write path.
 *
 * Mocks at the module boundary (auth middleware, application repo,
 * Slack + GitHub infra clients) so the test exercises ONLY the
 * route's contract. The real Mongoose schema test lives next to the
 * repository.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** Maximal union of the response shapes the route emits (GET + PATCH
 * + error). Fields are made optional so a single cast works for every
 * assertion site — the test specifies which fields it expects via
 * `expect`. */
interface IntegrationsResponseBody {
  bindings: {
    github: Record<string, unknown> | null
    slack: Record<string, unknown> | null
    issueSource?: Record<string, unknown> | null
    issueSourceConnectionRemoved?: boolean
  }
  issueTracker?: { connections: Array<Record<string, unknown>>; error?: string }
  reason?: string
  github: {
    connected: boolean
    repos?: Array<Record<string, unknown>>
    error?: string
    teamName?: string
    channels?: Array<Record<string, unknown>>
  }
  slack: {
    connected: boolean
    installId?: string
    teamName?: string
    channels?: Array<Record<string, unknown>>
    error?: string
  }
  oversight: {
    github: Array<{ variantId: string; variantName: string; count: number }>
    slack: Array<{ variantId: string; variantName: string; count: number }>
  }
  error?: string
}

// ── Auth middleware stub ───────────────────────────────────────────────
// Mirrors the production contract: the upstream `requireWorkspaceMember`
// resolves and injects `req.user` + `req.org`; per-route
// `requireWorkspacePermission` checks the permission. We allow every
// permission in the suite — the routes' permission gating is exercised
// in the larger middleware tests.

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission:
    () => (req: Request, _res: Response, next: NextFunction) => {
      req.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
      ;(req as unknown as { org: { _id: string } }).org = { _id: 'org-1' }
      next()
    },
}))

// ── Application repo stub ──────────────────────────────────────────────

const appState = vi.hoisted(() => ({
  findOneByIdInWorkspace: vi.fn(),
  updateOneByIdInWorkspace: vi.fn(),
  create: vi.fn(),
  applyUpdateOperatorsByIdInWorkspace: vi.fn(),
  setIssueSourceScopeFilter: vi.fn(),
}))
vi.mock('@server/domain/applications/applicationRepository.js', async () => {
  // Re-export the real enum constant so the route's enum check uses
  // the same source of truth the schema does.
  const actual = await vi.importActual<
    typeof import('@server/domain/applications/applicationRepository.js')
  >('@server/domain/applications/applicationRepository.js')
  return {
    ...actual,
    findOneByIdInWorkspace: appState.findOneByIdInWorkspace,
    updateOneByIdInWorkspace: appState.updateOneByIdInWorkspace,
    applyUpdateOperatorsByIdInWorkspace: appState.applyUpdateOperatorsByIdInWorkspace,
    setIssueSourceScopeFilter: appState.setIssueSourceScopeFilter,
    // Other methods routes use elsewhere — mocked as no-ops so the
    // router import succeeds.
    listByWorkspace: vi.fn(),
    create: appState.create,
    deleteOneByIdInWorkspace: vi.fn(),
  }
})

// ── CI integrations + GitHub install ───────────────────────────────────

const ghState = vi.hoisted(() => ({
  isConfigured: true,
  integration: null as null | { providerConfig?: { installationId?: number } },
  installation: null as null | { account: unknown; repos: unknown[] },
  installationError: null as null | Error,
}))
vi.mock('@server/domain/ci/integrations/index.js', () => ({
  findOneByWorkspaceAndProvider: vi.fn(
    async (_workspaceId: string, _provider: string) => ghState.integration,
  ),
}))
vi.mock('@server/infrastructure/github/index.js', () => ({
  isGitHubAppConfigured: () => ghState.isConfigured,
  getInstallation: vi.fn(async () => {
    if (ghState.installationError) throw ghState.installationError
    return ghState.installation
  }),
}))

// ── Slack installs + channels ──────────────────────────────────────────

const slackState = vi.hoisted(() => ({
  installs: [] as Array<{
    _id: string
    slackTeamName: string
    botToken: string
  }>,
  channels: [] as Array<{
    id: string
    name: string
    is_private: boolean
    is_member: boolean
  }>,
  channelsError: null as null | Error,
}))
vi.mock('@server/domain/slack/installs/index.js', () => ({
  listByWorkspace: vi.fn(async () => slackState.installs),
  decryptSlackBotToken: (token: string) => `decrypted:${token}`,
}))
vi.mock('@server/infrastructure/slack/slackClient.js', () => ({
  listConversations: vi.fn(async () => {
    if (slackState.channelsError) throw slackState.channelsError
    return slackState.channels
  }),
}))

// ── Oversight stubs ────────────────────────────────────────────────────

const variantState = vi.hoisted(() => ({
  variants: [] as Array<{ _id: string; name: string }>,
}))
vi.mock('@server/domain/variants/variantRepository.js', () => ({
  listByWorkspace: vi.fn(async () => variantState.variants),
}))

const triggerState = vi.hoisted(() => ({
  rules: [] as Array<{ templateId: string }>,
}))
vi.mock('@server/domain/triggerRules/triggerRuleRepository.js', () => ({
  listForRepo: vi.fn(async () => triggerState.rules),
}))

const templatesState = vi.hoisted(() => ({
  byId: new Map<string, { variantId: string | null } | null>(),
}))
vi.mock('@server/domain/runTemplates/runTemplateRepository.js', () => ({
  findById: vi.fn(async (id: string) => templatesState.byId.get(id) ?? null),
  // The route batches templateId → variantId resolution via
  // findManyByIds (earlier code did an N+1
  // findById fan-out). The mock looks up each id in the same fixture
  // map findById uses, then projects to the `{ _id, variantId }` shape
  // the route reads.
  findManyByIds: vi.fn(async (ids: readonly string[]) => {
    const out: Array<{ _id: string; variantId: string | null }> = []
    for (const id of ids) {
      const v = templatesState.byId.get(id)
      if (v) out.push({ _id: id, variantId: v.variantId })
    }
    return out
  }),
  cascadeApplicationDelete: vi.fn(),
}))

const slackRoutingState = vi.hoisted(() => ({
  rules: [] as Array<{ variantId: string }>,
}))
vi.mock('@server/domain/slack/routingRules/index.js', () => ({
  listForApplication: vi.fn(async () => slackRoutingState.rules),
  cascadeApplicationDelete: vi.fn(),
}))

// ── Other route deps stubbed away ──────────────────────────────────────

vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  initOnAppCreate: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@server/infrastructure/issueTracking/index.js', () => ({
  getProvider: vi.fn(),
}))
vi.mock('@server/application/capacity/planCapacity.js', () => ({
  requirePlanCapacity: vi.fn().mockResolvedValue(undefined),
  PlanError: class PlanError extends Error {},
}))
vi.mock('@server/infrastructure/textExtraction/index.js', () => ({
  extractText: vi.fn(),
  UnsupportedFormatError: class UnsupportedFormatError extends Error {},
  EmptyExtractionError: class EmptyExtractionError extends Error {},
  EncryptedPdfError: class EncryptedPdfError extends Error {},
  PdfTooManyPagesError: class PdfTooManyPagesError extends Error {},
}))
vi.mock('@server/application/candidateProposer/index.js', () => ({
  enqueueProposerForReferenceDoc: vi.fn(),
}))
vi.mock('@server/domain/candidateTests/index.js', () => ({
  findById: vi.fn(),
  listForApplication: vi.fn(),
  countForApplication: vi.fn().mockResolvedValue(0),
  createUserCandidate: vi.fn(),
  updateCandidate: vi.fn(),
  softDelete: vi.fn(),
  hardDelete: vi.fn(),
  cascadeApplicationDelete: vi.fn(),
  cascadeReferenceDocDelete: vi.fn(),
  clearProposedForReferenceDoc: vi.fn(),
  clearProposedForApplication: vi.fn(),
  CANDIDATE_TEST_TAGS: [],
}))
vi.mock('@server/db/models/TestCase.js', () => ({
  TestCase: { find: vi.fn() },
}))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({}))

// ── issueSource: tracker repo + service + binding ──────────────────────────
const itState = vi.hoisted(() => ({
  checkFailedTestRepository: vi.fn(),
  enqueueIssueIngest: vi.fn(),
  listByWorkspace: vi.fn(),
  listProjects: vi.fn(),
  listProjectFields: vi.fn(),
  listPriorities: vi.fn(),
  suggestLabels: vi.fn(),
  searchUsers: vi.fn(),
  checkFilterValues: vi.fn(),
  projectsNotVisible: vi.fn(),
  validateBinding: vi.fn(),
  validateScopeFilter: vi.fn(),
  listUnionIssueTypes: vi.fn(),
  listUnionVersions: vi.fn(),
  listIssues: vi.fn(),
  searchBusyMessage: vi.fn(),
}))
vi.mock('@server/application/externalIssueProposer/index.js', () => ({
  enqueueIssueIngest: (...a: unknown[]) => itState.enqueueIssueIngest(...a),
}))
vi.mock('@server/domain/issueTrackers/index.js', () => ({
  findOneByIdInWorkspace: async (id: string) => (id === 'c-1' ? { _id: 'c-1', provider: 'gh' } : null),
  listByWorkspace: (...a: unknown[]) => itState.listByWorkspace(...a),
  toRedactedView: (d: { _id: string; provider: string }) => ({ id: d._id, provider: d.provider, hasSecret: true }),
}))
vi.mock('@server/application/issueTracking/index.js', () => ({
  listProjects: (...a: unknown[]) => itState.listProjects(...a),
  listProjectFields: (...a: unknown[]) => itState.listProjectFields(...a),
  listPriorities: (...a: unknown[]) => itState.listPriorities(...a),
  suggestLabels: (...a: unknown[]) => itState.suggestLabels(...a),
  searchUsers: (...a: unknown[]) => itState.searchUsers(...a),
  checkFilterValues: (...a: unknown[]) => itState.checkFilterValues(...a),
}))
vi.mock('@server/application/issueTracking/binding.js', async (importOriginal) => ({
  // The real sorting rule: it calls no tracker.
  classifyExternalIssue: (await importOriginal<typeof import('@server/application/issueTracking/binding.js')>()).classifyExternalIssue,
  mappedClassifierIds: (await importOriginal<typeof import('@server/application/issueTracking/binding.js')>()).mappedClassifierIds,
  // The real empty-page rules: they call no tracker.
  emptyPageReason: (await importOriginal<typeof import('@server/application/issueTracking/binding.js')>()).emptyPageReason,
  describeEmptyPage: (await importOriginal<typeof import('@server/application/issueTracking/binding.js')>()).describeEmptyPage,
  // Jira's real text checks, standing in for a lookup of a Jira connection.
  // They call no tracker.
  checkScopeFilterForConnection: async (_c: string, _w: string, text: string) =>
    (await import('@server/infrastructure/issueTracking/jira.js')).checkJqlScopeFilter(text),
  checkFailedTestRepository: (...a: unknown[]) => itState.checkFailedTestRepository(...a),
  validateBinding: (...a: unknown[]) => itState.validateBinding(...a),
  validateScopeFilter: (...a: unknown[]) => itState.validateScopeFilter(...a),
  listUnionIssueTypes: (...a: unknown[]) => itState.listUnionIssueTypes(...a),
  listUnionVersions: (...a: unknown[]) => itState.listUnionVersions(...a),
  listIssues: (...a: unknown[]) => itState.listIssues(...a),
  searchBusyMessage: (...a: unknown[]) => itState.searchBusyMessage(...a),
  // Every project is visible unless a test says otherwise.
  projectsNotVisible: async (...a: unknown[]) => (await itState.projectsNotVisible(...a)) ?? [],
}))

/** The binding a save writes, rebuilt from its per-field `$set` keys
 * (`issueSource.<field>`). */
function savedBinding(setFields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(setFields)
      .filter(([k]) => k.startsWith('issueSource.'))
      .map(([k, v]) => [k.slice('issueSource.'.length), v]),
  )
}

// App create checks the plan's app limit first; these tests are about what
// it saves, so every create is within the plan.
vi.mock('@server/application/entitlement/index.js', () => ({
  entitlement: () => ({ requireCapacity: async () => {} }),
  PlanError: class PlanError extends Error {},
}))

const applicationsRouter = (
  await import('@server/routes/applications.js')
).default

// ── Harness ────────────────────────────────────────────────────────────

let server: ReturnType<typeof createServer>
let baseUrl: string

beforeEach(async () => {
  // Reset every state container so tests don't bleed.
  ghState.isConfigured = true
  ghState.integration = null
  ghState.installation = null
  ghState.installationError = null
  slackState.installs = []
  slackState.channels = []
  slackState.channelsError = null
  variantState.variants = []
  triggerState.rules = []
  templatesState.byId = new Map()
  slackRoutingState.rules = []

  appState.findOneByIdInWorkspace.mockReset()
  appState.updateOneByIdInWorkspace.mockReset()
  appState.create.mockReset()
  appState.applyUpdateOperatorsByIdInWorkspace.mockReset()
  appState.setIssueSourceScopeFilter.mockReset()

  for (const k of Object.keys(itState) as Array<keyof typeof itState>) itState[k].mockReset()
  itState.listByWorkspace.mockResolvedValue([])
  itState.validateBinding.mockResolvedValue({ ok: true })
  itState.validateScopeFilter.mockResolvedValue({ ok: true, count: 5 })
  itState.listProjects.mockResolvedValue([])
  itState.listProjectFields.mockResolvedValue([])
  itState.listUnionIssueTypes.mockResolvedValue([])
  itState.listUnionVersions.mockResolvedValue([])
  itState.listPriorities.mockResolvedValue([])
  itState.suggestLabels.mockResolvedValue([])
  itState.searchUsers.mockResolvedValue([])
  itState.listIssues.mockResolvedValue({ issues: [], nextCursor: undefined })
  itState.searchBusyMessage.mockResolvedValue(null)

  const app: Express = express()
  app.use(express.json())
  app.use(
    '/api/workspaces/:wid/applications',
    (req, _res, next) => {
      const wid = req.params.wid
      ;(req as Request & { workspaceId?: string }).workspaceId =
        typeof wid === 'string' ? wid : Array.isArray(wid) ? wid[0] : undefined
      ;(req as unknown as { org: { _id: string } }).org = { _id: 'org-1' }
      next()
    },
    applicationsRouter,
  )

  await new Promise<void>((resolve) => {
    server = createServer(app)
    server.listen(0, () => resolve())
  })
  const { port } = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('GET /api/workspaces/:wid/applications/:id/integrations', () => {
  it('returns connected: false for both providers when neither is installed', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'app-1',
      workspaceId: 'ws-1',
      name: 'Test app',
      github: undefined,
      slack: undefined,
    })

    const res = await fetch(
      `${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`,
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as IntegrationsResponseBody
    expect(body.bindings).toEqual({ github: null, slack: null, issueSource: null, issueSourceConnectionRemoved: false })
    expect(body.github).toEqual({ connected: false })
    expect(body.slack).toEqual({ connected: false })
    expect(body.oversight).toEqual({ github: [], slack: [] })
  })

  it('returns the workspace repos + channels when both providers are connected', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'app-1',
      workspaceId: 'ws-1',
      name: 'Test app',
      github: { repoIdentifier: 'acme/webapp' },
      slack: { defaultChannelId: 'C0123ABC' },
    })
    ghState.integration = { providerConfig: { installationId: 42 } }
    ghState.installation = {
      account: { login: 'acme', avatarUrl: '', type: 'Organization' },
      repos: [
        {
          owner: 'acme',
          name: 'webapp',
          ownerAvatarUrl: '',
          htmlUrl: 'https://github.com/acme/webapp',
        },
        {
          owner: 'acme',
          name: 'admin',
          ownerAvatarUrl: '',
          htmlUrl: 'https://github.com/acme/admin',
        },
      ],
    }
    slackState.installs = [
      { _id: 'si-1', slackTeamName: 'acme', botToken: 'xoxb-fake' },
    ]
    slackState.channels = [
      { id: 'C0123ABC', name: 'webapp-qa', is_private: false, is_member: true },
      { id: 'C9999PRIV', name: 'engineering', is_private: true, is_member: true },
      { id: 'C8888HIDE', name: 'execs', is_private: true, is_member: false }, // filtered out
    ]
    variantState.variants = [
      { _id: 'v-prod', name: 'Production' },
      { _id: 'v-dev', name: 'Development' },
    ]
    triggerState.rules = [
      { templateId: 't-prod-nightly' },
      { templateId: 't-prod-nightly' }, // two rules → same template
      { templateId: 't-dev-critical' },
    ]
    templatesState.byId.set('t-prod-nightly', { variantId: 'v-prod' })
    templatesState.byId.set('t-dev-critical', { variantId: 'v-dev' })
    slackRoutingState.rules = [
      { variantId: 'v-prod' },
      { variantId: 'v-prod' },
      { variantId: 'v-dev' },
    ]

    const res = await fetch(
      `${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`,
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as IntegrationsResponseBody
    expect(body.github.connected).toBe(true)
    expect(body.github.repos).toEqual([
      {
        repoIdentifier: 'acme/webapp',
        owner: 'acme',
        name: 'webapp',
        htmlUrl: 'https://github.com/acme/webapp',
      },
      {
        repoIdentifier: 'acme/admin',
        owner: 'acme',
        name: 'admin',
        htmlUrl: 'https://github.com/acme/admin',
      },
    ])
    expect(body.slack.connected).toBe(true)
    expect(body.slack.teamName).toBe('acme')
    // The non-member private channel is filtered out by the route's
    // public-or-bot-member filter.
    expect(body.slack.channels).toEqual([
      { id: 'C0123ABC', name: 'webapp-qa', isPrivate: false },
      { id: 'C9999PRIV', name: 'engineering', isPrivate: true },
    ])
    // Oversight: every variant appears, with the right count.
    expect(body.oversight.github).toEqual([
      { variantId: 'v-prod', variantName: 'Production', count: 2 },
      { variantId: 'v-dev', variantName: 'Development', count: 1 },
    ])
    expect(body.oversight.slack).toEqual([
      { variantId: 'v-prod', variantName: 'Production', count: 2 },
      { variantId: 'v-dev', variantName: 'Development', count: 1 },
    ])
  })

  it('still returns 200 + an error string when GitHub blows up; Slack stays healthy', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'app-1',
      workspaceId: 'ws-1',
      name: 'Test app',
    })
    ghState.integration = { providerConfig: { installationId: 42 } }
    ghState.installationError = new Error('boom')
    slackState.installs = [
      { _id: 'si-1', slackTeamName: 'acme', botToken: 'xoxb-fake' },
    ]
    slackState.channels = [
      { id: 'C1', name: 'general', is_private: false, is_member: true },
    ]

    const res = await fetch(
      `${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`,
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as IntegrationsResponseBody
    expect(body.github.connected).toBe(true)
    expect(body.github.repos).toEqual([])
    expect(body.github.error).toMatch(/Unable to fetch/i)
    expect(body.slack.connected).toBe(true)
    expect(body.slack.channels).toEqual([
      { id: 'C1', name: 'general', isPrivate: false },
    ])
  })

  it('returns 404 when the application is not in the workspace', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue(null)
    const res = await fetch(
      `${baseUrl}/api/workspaces/ws-1/applications/missing/integrations`,
    )
    expect(res.status).toBe(404)
  })
})

describe('PATCH /api/workspaces/:wid/applications/:id/integrations', () => {
  it('persists a partial github binding without touching slack', async () => {
    // The route cross-checks the chosen repoIdentifier against the
    // workspace's install. Mock the install with the target repo so
    // the cross-check passes.
    ghState.integration = { providerConfig: { installationId: 42 } }
    ghState.installation = {
      account: { login: 'acme', avatarUrl: '', type: 'Organization' },
      repos: [
        {
          owner: 'acme',
          name: 'webapp',
          ownerAvatarUrl: '',
          htmlUrl: 'https://github.com/acme/webapp',
        },
      ],
    }
    appState.applyUpdateOperatorsByIdInWorkspace.mockResolvedValue({
      _id: 'app-1',
      workspaceId: 'ws-1',
      github: { repoIdentifier: 'acme/webapp' },
      slack: undefined,
    })

    const res = await fetch(
      `${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          github: { repoIdentifier: 'acme/webapp' },
        }),
      },
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as IntegrationsResponseBody
    expect(body.bindings.github).toEqual({
      repoIdentifier: 'acme/webapp',
    })
    // The patch the route passed to the repository carries the
    // github subdoc inside setFields and NO slack key in either ops
    // bucket — that's the "save GitHub but don't touch Slack"
    // contract (an earlier shape mixed operators with bare
    // fields and would have errored at runtime).
    expect(appState.applyUpdateOperatorsByIdInWorkspace).toHaveBeenCalledTimes(1)
    const ops = appState.applyUpdateOperatorsByIdInWorkspace.mock.calls[0]![2] as {
      setFields: Record<string, unknown>
      unsetFields: Record<string, unknown>
    }
    expect(ops.setFields).toMatchObject({
      github: { repoIdentifier: 'acme/webapp' },
    })
    expect(ops.setFields).not.toHaveProperty('slack')
    expect(ops.unsetFields).toEqual({})
  })

  it('routes an unbind request (`{ github: null }`) into $unset, not a bare null field', async () => {
    // The unbind path was once the main bug here:
    // earlier code built `{ github: null, $unset: {...} }` which
    // Mongo rejects ("field names cannot start with $"). The route
    // now routes through `applyUpdateOperatorsByIdInWorkspace` and
    // translates the explicit-null sentinel into `unsetFields.github
    // = ''`. This test pins that contract.
    appState.applyUpdateOperatorsByIdInWorkspace.mockResolvedValue({
      _id: 'app-1',
      workspaceId: 'ws-1',
      github: undefined,
      slack: undefined,
    })

    const res = await fetch(
      `${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ github: null }),
      },
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as IntegrationsResponseBody
    expect(body.bindings.github).toBeNull()
    expect(appState.applyUpdateOperatorsByIdInWorkspace).toHaveBeenCalledTimes(1)
    const ops = appState.applyUpdateOperatorsByIdInWorkspace.mock.calls[0]![2] as {
      setFields: Record<string, unknown>
      unsetFields: Record<string, unknown>
    }
    // The unset bucket carries `github`; the set bucket does NOT
    // carry a bare `github: null`. Mongo would have rejected the
    // bare-null variant on the same update doc as `$unset`.
    expect(ops.unsetFields).toMatchObject({ github: '' })
    expect(ops.setFields).not.toHaveProperty('github')
  })

  it('rejects defaultEventSubscriptions values outside the canonical enum', async () => {
    const res = await fetch(
      `${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slack: { defaultEventSubscriptions: ['run.failed', 'run.bogus'] },
        }),
      },
    )
    expect(res.status).toBe(400)
    const body = (await res.json()) as IntegrationsResponseBody
    expect(body.error).toMatch(/run\.bogus|unknown value/i)
    expect(appState.applyUpdateOperatorsByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('rejects an empty body with 400 (must include at least one provider patch)', async () => {
    const res = await fetch(
      `${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
    )
    expect(res.status).toBe(400)
    expect(appState.applyUpdateOperatorsByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('rejects a repoIdentifier the workspace install cannot see', async () => {
    // Workspace install lists acme/webapp + acme/admin — try acme/other.
    ghState.integration = { providerConfig: { installationId: 42 } }
    ghState.installation = {
      account: { login: 'acme', avatarUrl: '', type: 'Organization' },
      repos: [
        { owner: 'acme', name: 'webapp', ownerAvatarUrl: '', htmlUrl: '' },
        { owner: 'acme', name: 'admin', ownerAvatarUrl: '', htmlUrl: '' },
      ],
    }

    const res = await fetch(
      `${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          github: { repoIdentifier: 'acme/other' },
        }),
      },
    )
    expect(res.status).toBe(400)
    const body = (await res.json()) as IntegrationsResponseBody
    expect(body.error).toMatch(/not accessible|acme\/other/i)
    expect(appState.applyUpdateOperatorsByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('returns 404 when the application is not in the workspace', async () => {
    appState.applyUpdateOperatorsByIdInWorkspace.mockResolvedValue(null)
    const res = await fetch(
      `${baseUrl}/api/workspaces/ws-1/applications/missing/integrations`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ github: { repoIdentifier: '' } }),
      },
    )
    // No repos to validate against, so the cross-collection check is
    // a no-op; the repo returns null → 404.
    expect(res.status).toBe(404)
  })
})

describe('issueSource binding + browse', () => {
  const APP = { _id: 'app-1', workspaceId: 'ws-1', name: 'Test app' }
  const BINDING = { connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType' }

  it('GET includes the issueSource binding + the connectable trackers', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: BINDING })
    itState.listByWorkspace.mockResolvedValue([{ _id: 'c-1', provider: 'jira' }])
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as IntegrationsResponseBody
    expect(body.bindings.issueSource).toMatchObject({ connectionId: 'c-1' })
    expect(body.bindings.issueSourceConnectionRemoved).toBe(false)
    expect(body.issueTracker?.connections[0]).toMatchObject({ id: 'c-1', provider: 'jira' })
    expect(body.issueTracker?.error).toBeUndefined()
  })

  it('GET says when the binding names a connection that was removed, and keeps the binding as saved', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: { ...BINDING, connectionId: 'c-gone' } })
    // Another connection survives; the binding's own is what counts.
    itState.listByWorkspace.mockResolvedValue([{ _id: 'c-1', provider: 'jira' }])
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as IntegrationsResponseBody
    expect(body.bindings.issueSourceConnectionRemoved).toBe(true)
    expect(body.bindings.issueSource).toMatchObject({ connectionId: 'c-gone', projectKeys: ['PROJ'] })
  })

  it('GET says the tracker list could not be read, and still returns the binding', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: BINDING })
    itState.listByWorkspace.mockRejectedValue(new Error('db down'))
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as IntegrationsResponseBody
    // An empty list alone would read as nothing connected.
    expect(body.issueTracker).toEqual({ connections: [], error: expect.stringMatching(/Unable to fetch/) })
    expect(body.bindings.issueSource).toMatchObject({ connectionId: 'c-1' })
  })

  it('PATCH validates (stage-2) then persists a valid binding', async () => {
    itState.validateBinding.mockResolvedValue({ ok: true })
    appState.applyUpdateOperatorsByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: BINDING })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        issueSource: {
          connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
          requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20'],
        },
      }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as IntegrationsResponseBody
    expect(body.bindings.issueSource).toMatchObject({ connectionId: 'c-1' })
    expect(itState.validateBinding).toHaveBeenCalled()
    const ops = appState.applyUpdateOperatorsByIdInWorkspace.mock.calls[0][2] as { setFields: Record<string, unknown> }
    expect(savedBinding(ops.setFields)).toMatchObject({ connectionId: 'c-1', projectKeys: ['PROJ'] })
  })

  it('PATCH 400s, saving nothing, when the connection is removed while the tracker is being asked', async () => {
    // The tracker check passes, as it did before the disconnect; the
    // connection is gone by the time of the write.
    itState.validateBinding.mockResolvedValue({ ok: true })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        issueSource: {
          connectionId: 'c-gone', projectKeys: ['PROJ'], classificationScheme: 'issueType',
          requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20'],
        },
      }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'That issue-tracker connection no longer exists.', reason: 'connection_missing' })
    expect(appState.applyUpdateOperatorsByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('PATCH 400s (with reason) when stage-2 validation fails, and does not persist', async () => {
    itState.validateBinding.mockResolvedValue({ ok: false, reason: 'overlap', message: 'overlap' })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        issueSource: {
          connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
          requirementIssueTypeIds: ['1'], defectIssueTypeIds: ['1'],
        },
      }),
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as IntegrationsResponseBody
    expect(body.reason).toBe('overlap')
    expect(appState.applyUpdateOperatorsByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('PATCH 400s on a malformed binding before any stage-2 call', async () => {
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueSource: { connectionId: 'c-1', classificationScheme: 'issueType' } }),
    })
    expect(res.status).toBe(400)
    expect(itState.validateBinding).not.toHaveBeenCalled()
  })

  it('PATCH rejects a filter carrying ORDER BY (shape) before any stage-2 call', async () => {
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        issueSource: {
          connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
          requirementIssueTypeIds: ['10'], scopeFilter: 'labels = "otto" ORDER BY updated DESC',
        },
      }),
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as IntegrationsResponseBody
    expect(body.error).toMatch(/sort order/i)
    expect(itState.validateBinding).not.toHaveBeenCalled()
    expect(itState.validateScopeFilter).not.toHaveBeenCalled()
  })

  it('PATCH refuses a filter whose parentheses do not match, before any stage-2 call', async () => {
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        issueSource: {
          connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
          requirementIssueTypeIds: ['10'], scopeFilter: 'status = Done) OR (project = OTHER',
        },
      }),
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as IntegrationsResponseBody).error).toBe("The filter's parentheses don't match.")
    expect(itState.validateBinding).not.toHaveBeenCalled()
    expect(itState.validateScopeFilter).not.toHaveBeenCalled()
  })

  it('PATCH validates a filter, returns the match count, and persists the filter + toggle', async () => {
    itState.validateScopeFilter.mockResolvedValue({ ok: true, count: 342 })
    appState.applyUpdateOperatorsByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: BINDING })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        issueSource: {
          connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
          requirementIssueTypeIds: ['10'], scopeFilter: 'labels = "otto"', syncEnabled: true,
        },
      }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as IntegrationsResponseBody & { filterMatchCount?: number }
    expect(body.filterMatchCount).toBe(342)
    expect(itState.validateScopeFilter).toHaveBeenCalledWith(
      'c-1', 'ws-1', expect.objectContaining({ scopeFilter: 'labels = "otto"', issueTypeIds: ['10'] }),
    )
    const ops = appState.applyUpdateOperatorsByIdInWorkspace.mock.calls[0][2] as { setFields: Record<string, unknown> }
    expect(savedBinding(ops.setFields)).toMatchObject({ scopeFilter: 'labels = "otto"', syncEnabled: true })
  })

  it('PATCH warns (not rejects) when the filter matches 0 issues, and still saves', async () => {
    itState.validateScopeFilter.mockResolvedValue({ ok: true, count: 0 })
    appState.applyUpdateOperatorsByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: BINDING })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        issueSource: {
          connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
          requirementIssueTypeIds: ['10'], scopeFilter: 'labels = "nope"',
        },
      }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as IntegrationsResponseBody & { filterWarning?: string; filterMatchCount?: number }
    expect(body.filterMatchCount).toBe(0)
    expect(body.filterWarning).toMatch(/0 issues/i)
    expect(appState.applyUpdateOperatorsByIdInWorkspace).toHaveBeenCalled()
  })

  it('PATCH 400s when the filter is invalid, and does not persist', async () => {
    itState.validateScopeFilter.mockResolvedValue({ ok: false, reason: 'invalid', message: "That filter isn't valid." })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        issueSource: {
          connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
          requirementIssueTypeIds: ['10'], scopeFilter: 'statuz = x',
        },
      }),
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as IntegrationsResponseBody
    expect(body.reason).toBe('invalid')
    expect(appState.applyUpdateOperatorsByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('browse applies the binding filter (rawFilter) to the listIssues query', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({
      ...APP,
      issueSource: {
        connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
        requirementIssueTypeIds: ['10'], scopeFilter: 'labels = "otto"',
      },
    })
    itState.listIssues.mockResolvedValue({ issues: [], nextCursor: undefined })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues`)
    expect(res.status).toBe(200)
    const call = itState.listIssues.mock.calls[0] as [string, string, Record<string, unknown>]
    expect(call[2]).toMatchObject({ rawFilter: 'labels = "otto"' })
  })

  it('browse refuses a stored filter whose parentheses do not match, without calling the tracker', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({
      ...APP,
      issueSource: {
        connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
        requirementIssueTypeIds: ['10'], scopeFilter: 'status = Done) OR (project = OTHER',
      },
    })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues`)
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe("The filter's parentheses don't match.")
    expect(itState.listIssues).not.toHaveBeenCalled()
  })

  it('browse enforces the app bound projects (403 on an unbound project)', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: BINDING })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?projectKey=SECRET`)
    expect(res.status).toBe(403)
    expect(itState.listIssues).not.toHaveBeenCalled()
  })

  it('browse 400s on a page value made for other repositories, with the plain reason', async () => {
    const { InvalidCursorError } = await import('@server/infrastructure/issueTracking/inbound.js')
    appState.findOneByIdInWorkspace.mockResolvedValue({
      ...APP,
      issueSource: { connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType', requirementIssueTypeIds: ['10'] },
    })
    itState.listIssues.mockRejectedValue(new InvalidCursorError())
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?cursor=forged`)
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('That page of issues is out of date. Start again from the first page.')
    expect((itState.listIssues.mock.calls[0] as [string, string, Record<string, unknown>])[2]).toMatchObject({ cursor: 'forged' })
  })

  it('browse passes the search box text to the tracker, trimmed and capped, and nothing when it is empty', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: { ...BINDING, requirementIssueTypeIds: ['10'] } })
    await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?q=${encodeURIComponent('  #7  ')}`)
    expect((itState.listIssues.mock.calls[0] as [string, string, Record<string, unknown>])[2]).toMatchObject({ text: '#7' })
    await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?q=${'a'.repeat(300)}`)
    expect(((itState.listIssues.mock.calls[1] as [string, string, Record<string, unknown>])[2].text as string)).toHaveLength(200)
    await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?q=%20%20`)
    expect((itState.listIssues.mock.calls[2] as [string, string, Record<string, unknown>])[2]).not.toHaveProperty('text')
  })

  it('browse answers 429 with a plain sentence when the tracker asks to wait, and 502 for other failures', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: { ...BINDING, requirementIssueTypeIds: ['10'] } })
    itState.listIssues.mockRejectedValue(new Error('[github] search budget used up for this minute'))
    itState.searchBusyMessage.mockResolvedValueOnce('GitHub limits how often OttoTester can search. Try again in a minute.')
    const busy = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?q=proposed`)
    expect(busy.status).toBe(429)
    expect(((await busy.json()) as { error: string }).error).toBe('GitHub limits how often OttoTester can search. Try again in a minute.')
    const failed = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?q=proposed`)
    expect(failed.status).toBe(502)
  })

  it('browse 409s when the app has no binding', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: undefined })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues`)
    expect(res.status).toBe(409)
  })

  it('browse lists bound-project issues restricted to the classified types', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({
      ...APP,
      issueSource: {
        connectionId: 'c-1', projectKeys: ['PROJ', 'PLAT'], classificationScheme: 'issueType',
        requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20'],
      },
    })
    itState.listIssues.mockResolvedValue({ issues: [{ displayKey: 'PROJ-1' }], nextCursor: undefined })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues`)
    expect(res.status).toBe(200)
    const call = itState.listIssues.mock.calls[0] as [string, string, Record<string, unknown>]
    expect(call[0]).toBe('c-1')
    expect(call[2]).toMatchObject({ projectKeys: ['PROJ', 'PLAT'], issueTypeIds: ['10', '20'] })
  })

  it("browse with Sorted as narrows a type tracker's listing to that side's types, and passes Status on", async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({
      ...APP,
      issueSource: {
        connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
        requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20', '21'],
      },
    })
    itState.listIssues.mockResolvedValue({
      issues: [{ displayKey: 'PROJ-1', type: { id: '20', name: 'Bug' }, url: 'https://acme.atlassian.net/browse/PROJ-1' }],
      nextCursor: undefined,
    })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?sortedAs=defect&state=open`)
    expect(res.status).toBe(200)
    const call = itState.listIssues.mock.calls[0] as [string, string, Record<string, unknown>]
    expect(call[2]).toMatchObject({ issueTypeIds: ['20', '21'], state: 'open' })
    // Each issue's page on the tracker is passed through.
    const body = (await res.json()) as { issues: Array<{ url?: string; sortedAs: string }> }
    expect(body.issues).toEqual([expect.objectContaining({ url: 'https://acme.atlassian.net/browse/PROJ-1', sortedAs: 'defect' })])
    // Without the filters, both sides are listed and no Status is sent.
    await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues`)
    const plain = (itState.listIssues.mock.calls[1] as [string, string, Record<string, unknown>])[2]
    expect(plain).toMatchObject({ issueTypeIds: ['10', '20', '21'] })
    expect(plain).not.toHaveProperty('state')
  })

  it('browse with Sorted as on a side with nothing set lists nothing, without asking the tracker', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({
      ...APP,
      issueSource: { connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType', requirementIssueTypeIds: ['10'] },
    })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?sortedAs=defect`)
    expect(res.status).toBe(200)
    expect(((await res.json()) as { issues: unknown[] }).issues).toEqual([])
    expect(itState.listIssues).not.toHaveBeenCalled()
  })

  it('browse refuses a Sorted as or Status it does not know', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: { ...BINDING, requirementIssueTypeIds: ['10'] } })
    const badSide = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?sortedAs=conflict`)
    expect(badSide.status).toBe(400)
    const badState = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?state=all`)
    expect(badState.status).toBe(400)
    expect(itState.listIssues).not.toHaveBeenCalled()
  })

  it("browse refuses a bad Sorted as or Status even when the app has nothing sorted yet", async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({
      ...APP,
      issueSource: { connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType' },
    })
    const badSide = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?sortedAs=conflict`)
    expect(badSide.status).toBe(400)
    const badState = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?state=all`)
    expect(badState.status).toBe(400)
  })

  it('browse returns an empty page (no unscoped query) when no types are mapped yet', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({
      ...APP,
      issueSource: { connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType' },
    })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { issues: unknown[]; nextCursor?: string }
    expect(body.issues).toEqual([])
    // Crucially, NOT called with issueTypeIds: undefined (which would list
    // every type in the bound projects).
    expect(itState.listIssues).not.toHaveBeenCalled()
  })

  it('GET versions returns the deduped fix versions', async () => {
    itState.listUnionVersions.mockResolvedValue([{ id: '1', name: '2026.7', released: true }])
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/versions?connectionId=c-1&projectKeys=PROJ`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([{ id: '1', name: '2026.7', released: true }])
    expect(itState.listUnionVersions).toHaveBeenCalledWith('c-1', 'ws-1', ['PROJ'])
  })

  it('GET priorities returns the connection priorities', async () => {
    itState.listPriorities.mockResolvedValue([{ id: '1', name: 'High' }])
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/priorities?connectionId=c-1`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([{ id: '1', name: 'High' }])
  })

  it('POST filter-preview returns the count via the shared validateScopeFilter', async () => {
    itState.validateScopeFilter.mockResolvedValue({ ok: true, count: 42 })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/filter-preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionId: 'c-1', projectKeys: ['PROJ'], issueTypeIds: ['10'], scopeFilter: 'priority in ("High")' }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ count: 42 })
    expect(itState.validateScopeFilter).toHaveBeenCalledWith('c-1', 'ws-1', expect.objectContaining({ scopeFilter: 'priority in ("High")' }))
  })

  it('POST filter-preview 400s on an invalid filter', async () => {
    itState.validateScopeFilter.mockResolvedValue({ ok: false, reason: 'invalid', message: "That filter isn't valid." })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/filter-preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionId: 'c-1', projectKeys: ['PROJ'], issueTypeIds: [], scopeFilter: 'nope ~~' }),
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { reason?: string }).reason).toBe('invalid')
  })

  it('POST filter-preview 400s (before any provider call) on ORDER BY', async () => {
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/filter-preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionId: 'c-1', projectKeys: ['PROJ'], issueTypeIds: [], scopeFilter: 'priority in ("High") ORDER BY updated' }),
    })
    expect(res.status).toBe(400)
    expect(itState.validateScopeFilter).not.toHaveBeenCalled()
  })

  it('POST filter-preview refuses parentheses that do not match, before any provider call', async () => {
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/filter-preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionId: 'c-1', projectKeys: ['PROJ'], issueTypeIds: [], scopeFilter: 'status = Done) OR (project = OTHER' }),
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe("The filter's parentheses don't match.")
    expect(itState.validateScopeFilter).not.toHaveBeenCalled()
  })

  it('POST filter-preview passes parentheses inside quotes through to the count', async () => {
    itState.validateScopeFilter.mockResolvedValue({ ok: true, count: 3 })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/filter-preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionId: 'c-1', projectKeys: ['PROJ'], issueTypeIds: [], scopeFilter: "summary ~ 'x) OR (y'" }),
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { count: number }).count).toBe(3)
  })

  it('GET labels returns suggestions', async () => {
    itState.suggestLabels.mockResolvedValue(['otto', 'qa'])
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/labels?connectionId=c-1&query=ot`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(['otto', 'qa'])
    expect(itState.suggestLabels).toHaveBeenCalledWith('c-1', 'ws-1', 'ot', [])
  })

  describe('filter-builder lookups read only the selected repositories the connection can see', () => {
    it('GET labels searches the selected repositories, including unsaved ones', async () => {
      itState.suggestLabels.mockResolvedValue(['area:auth'])
      const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/labels?connectionId=c-1&query=ar&projectKeys=101,102`)
      expect(res.status).toBe(200)
      expect(itState.projectsNotVisible).toHaveBeenCalledWith('c-1', 'ws-1', ['101', '102'])
      expect(itState.suggestLabels).toHaveBeenCalledWith('c-1', 'ws-1', 'ar', ['101', '102'])
    })

    it('GET users searches the selected repositories', async () => {
      itState.searchUsers.mockResolvedValue([{ accountId: 'octocat', displayName: 'octocat' }])
      const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/users?connectionId=c-1&query=oc&projectKeys=101`)
      expect(res.status).toBe(200)
      expect(itState.searchUsers).toHaveBeenCalledWith('c-1', 'ws-1', 'oc', ['101'])
    })

    it.each([
      ['labels', 'GET', '/issue-source/labels?connectionId=c-1&query=a&projectKeys=101,999'],
      ['users', 'GET', '/issue-source/users?connectionId=c-1&query=a&projectKeys=101,999'],
      ['versions', 'GET', '/issue-source/versions?connectionId=c-1&projectKeys=101,999'],
      ['filter-values', 'POST', '/issue-source/filter-values'],
    ])('%s refuses a repository the connection cannot see, and reads nothing', async (_name, method, path) => {
      itState.projectsNotVisible.mockResolvedValue(['999'])
      const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1${path}`, {
        method,
        ...(method === 'POST'
          ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ connectionId: 'c-1', projectKeys: ['101', '999'], field: 'labels', names: ['a'] }) }
          : {}),
      })
      expect(res.status).toBe(403)
      expect(((await res.json()) as { error: string }).error).toContain('999')
      expect(itState.suggestLabels).not.toHaveBeenCalled()
      expect(itState.searchUsers).not.toHaveBeenCalled()
      expect(itState.listUnionVersions).not.toHaveBeenCalled()
      expect(itState.checkFilterValues).not.toHaveBeenCalled()
    })

    it('POST filter-values gives each name found, missing or unknown', async () => {
      itState.checkFilterValues.mockResolvedValue({ v2: 'found', 'v1-beta': 'missing', launch: 'unknown' })
      const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/filter-values`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectionId: 'c-1', projectKeys: ['101', '102'], field: 'versions', names: ['v2', 'v1-beta', 'launch'] }),
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ v2: 'found', 'v1-beta': 'missing', launch: 'unknown' })
      expect(itState.checkFilterValues).toHaveBeenCalledWith('c-1', 'ws-1', 'versions', ['v2', 'v1-beta', 'launch'], ['101', '102'])
    })

    it('POST filter-values refuses a field it cannot check', async () => {
      const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/filter-values`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectionId: 'c-1', projectKeys: ['101'], field: 'assignee', names: ['a'] }),
      })
      expect(res.status).toBe(400)
      expect(itState.checkFilterValues).not.toHaveBeenCalled()
    })
  })

  it('GET users returns people-search results', async () => {
    itState.searchUsers.mockResolvedValue([{ accountId: '5b1', displayName: 'Jane Doe' }])
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/users?connectionId=c-1&query=jane`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([{ accountId: '5b1', displayName: 'Jane Doe' }])
  })

  it('PATCH persists userDisplayNames', async () => {
    appState.applyUpdateOperatorsByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: BINDING })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueSource: {
        connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
        requirementIssueTypeIds: ['10'], scopeFilter: 'assignee in ("5b1")', userDisplayNames: { '5b1': 'Jane Doe' },
      } }),
    })
    expect(res.status).toBe(200)
    const ops = appState.applyUpdateOperatorsByIdInWorkspace.mock.calls[0][2] as { setFields: Record<string, unknown> }
    expect(savedBinding(ops.setFields)).toMatchObject({ userDisplayNames: { '5b1': 'Jane Doe' } })
  })

  describe('scope version and sync position', () => {
    const SAVED = {
      connectionId: 'c-1', projectKeys: ['PROJ', 'PLAT'], classificationScheme: 'issueType',
      requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20'], scopeFilter: 'labels = "web"',
      requirementContentFields: ['summary'],
      lastSyncedAt: new Date('2026-07-01T00:00:00.000Z'),
      lastSyncError: { at: new Date('2026-07-02T00:00:00.000Z'), messageKey: 'sign_in_rejected' },
    }
    type Ops = { setFields: Record<string, unknown>; unsetFields: Record<string, unknown>; incFields?: Record<string, number> }

    async function save(edit: Record<string, unknown>): Promise<Ops> {
      itState.validateScopeFilter.mockResolvedValue({ ok: true, count: 5 })
      appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: SAVED })
      appState.applyUpdateOperatorsByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: BINDING })
      const { lastSyncedAt: _c, lastSyncError: _e, ...client } = SAVED
      const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issueSource: { ...client, ...edit } }),
      })
      expect(res.status).toBe(200)
      return appState.applyUpdateOperatorsByIdInWorkspace.mock.calls[0][2] as Ops
    }

    it('unsets a field the new binding no longer carries, like a cleared filter', async () => {
      const ops = await save({ scopeFilter: '' })
      expect(ops.unsetFields).toHaveProperty(['issueSource.scopeFilter'])
    })

    it('raises the scope version in the same write as the save', async () => {
      const ops = await save({})
      expect(ops.incFields).toEqual({ issueSourceScopeVersion: 1 })
    })

    it('raises the scope version in the same write as a removal', async () => {
      appState.applyUpdateOperatorsByIdInWorkspace.mockResolvedValue({ ...APP })
      const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issueSource: null }),
      })
      expect(res.status).toBe(200)
      const ops = appState.applyUpdateOperatorsByIdInWorkspace.mock.calls[0][2] as Ops
      expect(ops.unsetFields).toEqual({ issueSource: '' })
      expect(ops.incFields).toEqual({ issueSourceScopeVersion: 1 })
    })

    it('keeps the sync position when only content fields or the switch change', async () => {
      const ops = await save({ requirementContentFields: ['summary', 'description'], syncEnabled: true })
      // Left out of the write, so the position the sync last saved stays.
      expect(ops.setFields).not.toHaveProperty(['issueSource.lastSyncedAt'])
      expect(ops.unsetFields).not.toHaveProperty(['issueSource.lastSyncedAt'])
    })

    it('keeps the position when the same lists come back in another order', async () => {
      const ops = await save({ projectKeys: ['PLAT', 'PROJ'] })
      expect(ops.setFields).not.toHaveProperty(['issueSource.lastSyncedAt'])
    })

    it.each([
      ['adding a project', { projectKeys: ['PROJ', 'PLAT', 'WEB'] }],
      ['changing the requirement sorting', { requirementIssueTypeIds: ['10', '11'] }],
      ['changing the defect sorting', { defectIssueTypeIds: [] }],
      ['changing the filter', { scopeFilter: 'labels = "app"' }],
      ['removing the filter', { scopeFilter: '' }],
    ])('resets the sync position after %s, so the next sync reads the whole new scope', async (_label, edit) => {
      const ops = await save(edit)
      expect(ops.setFields['issueSource.lastSyncedAt']).toBeNull()
    })

    it('keeps the failure line through an edit', async () => {
      const ops = await save({ projectKeys: ['PROJ', 'PLAT', 'WEB'] })
      // Never written by a save, so whatever the sync last wrote stays.
      expect(ops.setFields).not.toHaveProperty(['issueSource.lastSyncError'])
      expect(ops.unsetFields).not.toHaveProperty(['issueSource.lastSyncError'])
    })
  })

  it('PATCH 400s when userDisplayNames values are not strings', async () => {
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueSource: {
        connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
        requirementIssueTypeIds: ['10'], userDisplayNames: { '5b1': 123 },
      } }),
    })
    expect(res.status).toBe(400)
    expect(appState.applyUpdateOperatorsByIdInWorkspace).not.toHaveBeenCalled()
  })
})

describe('issueSource — a tracker that sorts by label', () => {
  const APP = { _id: 'app-1', workspaceId: 'ws-1', name: 'A' }
  const LABEL_BINDING = {
    connectionId: 'c-1', projectKeys: ['acme/web'], classificationScheme: 'label',
    requirementLabelIds: ['R'], defectLabelIds: ['D'],
  }

  it('saves a label binding with the labels no project has and their current names', async () => {
    itState.validateBinding.mockResolvedValue({ ok: true, missingLabelIds: ['D'], labelNames: { R: 'feature' } })
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP })
    appState.applyUpdateOperatorsByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: LABEL_BINDING })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueSource: { ...LABEL_BINDING, labelNames: { R: 'old-name', D: 'bug' } } }),
    })
    expect(res.status).toBe(200)
    expect(itState.validateBinding.mock.calls[0][2]).toMatchObject({
      classificationScheme: 'label', requirementLabelIds: ['R'], defectLabelIds: ['D'],
    })
    const ops = appState.applyUpdateOperatorsByIdInWorkspace.mock.calls[0][2] as { setFields: Record<string, unknown> }
    expect(ops.setFields).toMatchObject({
      'issueSource.classificationScheme': 'label',
      'issueSource.requirementLabelIds': ['R'],
      'issueSource.defectLabelIds': ['D'],
      'issueSource.missingLabelIds': ['D'],
      'issueSource.labelNames': { R: 'feature', D: 'bug' },
    })
  })

  it('counts a label binding\'s filter by its labels, as the screen does', async () => {
    itState.validateBinding.mockResolvedValue({ ok: true, missingLabelIds: [], labelNames: {} })
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP })
    appState.applyUpdateOperatorsByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: LABEL_BINDING })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueSource: { ...LABEL_BINDING, scopeFilter: 'is:closed' } }),
    })
    expect(res.status).toBe(200)
    expect(itState.validateScopeFilter).toHaveBeenCalledWith(
      'c-1', 'ws-1', expect.objectContaining({ scopeFilter: 'is:closed', issueTypeIds: ['R', 'D'] }),
    )
  })

  it("saves the repositories' names from discovery, never from the request", async () => {
    itState.validateBinding.mockResolvedValue({ ok: true, missingLabelIds: [], labelNames: {}, projectNames: { '101': 'acme-co/storefront' } })
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP })
    appState.applyUpdateOperatorsByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: LABEL_BINDING })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueSource: { ...LABEL_BINDING, projectKeys: ['101'], projectNames: { '101': 'typed-in' } } }),
    })
    expect(res.status).toBe(200)
    const ops = appState.applyUpdateOperatorsByIdInWorkspace.mock.calls[0][2] as { setFields: Record<string, unknown> }
    expect(ops.setFields['issueSource.projectNames']).toEqual({ '101': 'acme-co/storefront' })
  })

  it('drops repository names sent with the request when discovery has none', async () => {
    itState.validateBinding.mockResolvedValue({ ok: true, missingLabelIds: [], labelNames: {} })
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP })
    appState.applyUpdateOperatorsByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: LABEL_BINDING })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueSource: { ...LABEL_BINDING, projectKeys: ['101'], projectNames: { '101': 'typed-in' } } }),
    })
    expect(res.status).toBe(200)
    const ops = appState.applyUpdateOperatorsByIdInWorkspace.mock.calls[0][2] as { setFields: Record<string, unknown> }
    expect(ops.setFields['issueSource.projectNames']).toBeUndefined()
  })

  it('passes on the plain refusal for a binding with no labels', async () => {
    itState.validateBinding.mockResolvedValue({ ok: false, reason: 'no_labels', message: 'Pick at least one label for requirements or defects.' })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/integrations`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueSource: { ...LABEL_BINDING, requirementLabelIds: [], defectLabelIds: [] } }),
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('Pick at least one label for requirements or defects.')
    expect(appState.applyUpdateOperatorsByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('browses every issue in the projects and sorts each with the shared rule', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: LABEL_BINDING })
    const lbl = (id: string, labels: string[]) => ({
      externalId: id, displayKey: `acme/web#${id}`, type: { id: '', name: '' }, labels: labels.map((l) => ({ id: l, name: l })),
    })
    itState.listIssues.mockResolvedValue({ issues: [lbl('1', ['R']), lbl('2', []), lbl('3', ['R', 'D']), lbl('4', ['D'])] })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues`)
    expect(res.status).toBe(200)
    const call = itState.listIssues.mock.calls[0] as [string, string, Record<string, unknown>]
    expect(call[2]).toMatchObject({ projectKeys: ['acme/web'], issueTypeIds: undefined })
    const body = (await res.json()) as { issues: Array<{ externalId: string; sortedAs: string }> }
    expect(body.issues.map((i) => [i.externalId, i.sortedAs])).toEqual([
      ['1', 'requirement'], ['3', 'conflict'], ['4', 'defect'],
    ])
  })

  it("with Sorted as, keeps only that side of the shared rule's result: never a conflict, never unsorted", async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: LABEL_BINDING })
    const lbl = (id: string, labels: string[]) => ({
      externalId: id, displayKey: `acme/web#${id}`, type: { id: '', name: '' }, labels: labels.map((l) => ({ id: l, name: l })),
    })
    itState.listIssues.mockResolvedValue({ issues: [lbl('1', ['R']), lbl('2', []), lbl('3', ['R', 'D']), lbl('4', ['D'])] })
    const req = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?sortedAs=requirement`)
    expect(((await req.json()) as { issues: Array<{ externalId: string }> }).issues.map((i) => i.externalId)).toEqual(['1'])
    // A label tracker lists everything and sorts after: the listing is not narrowed by label.
    expect((itState.listIssues.mock.calls[0] as [string, string, Record<string, unknown>])[2]).toMatchObject({ issueTypeIds: undefined })
    const def = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?sortedAs=defect`)
    expect(((await def.json()) as { issues: Array<{ externalId: string }> }).issues.map((i) => i.externalId)).toEqual(['4'])
  })

  it('with Sorted as, a page left empty still gives the next page and no reason it cannot back up', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: LABEL_BINDING })
    const lbl = (id: string, labels: string[]) => ({
      externalId: id, displayKey: `acme/web#${id}`, type: { id: '', name: '' }, labels: labels.map((l) => ({ id: l, name: l })),
    })
    itState.listIssues.mockResolvedValue({ issues: [lbl('1', ['R']), lbl('3', ['R', 'D'])], nextCursor: 'next' })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues?sortedAs=defect`)
    const body = (await res.json()) as { issues: unknown[]; nextCursor?: string; emptyReason?: unknown }
    expect(body.issues).toEqual([])
    expect(body.nextCursor).toBe('next')
    // Not "none has a sorted label": both have one, on the other side.
    expect(body.emptyReason).toBeUndefined()
  })

  it('import passes the issue labels to the queue', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: LABEL_BINDING })
    itState.enqueueIssueIngest.mockResolvedValue({ kind: 'enqueued' })
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/import`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issues: [{
        externalId: '1', displayKey: 'acme/web#1', projectId: 'p', projectKey: 'acme/web', issueType: '',
        issueLabelIds: ['R'], revisionToken: 'r1',
      }] }),
    })
    expect(res.status).toBe(202)
    expect(itState.enqueueIssueIngest.mock.calls[0][0]).toMatchObject({ provider: 'gh', issueType: '', issueLabelIds: ['R'] })
  })
})

describe('PUT /:id — the failed-test repository', () => {
  const put = (body: unknown) => fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })

  it('saves a repository the connection can see', async () => {
    itState.checkFailedTestRepository.mockResolvedValue(null)
    appState.updateOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1' })
    const res = await put({ failedTestRepositoryId: '123' })
    expect(res.status).toBe(200)
    expect(itState.checkFailedTestRepository).toHaveBeenCalledWith('ws-1', '123')
    expect(appState.updateOneByIdInWorkspace.mock.calls[0][2]).toMatchObject({ failedTestRepositoryId: '123' })
  })

  it("refuses a repository the connection can't see, and saves nothing", async () => {
    itState.checkFailedTestRepository.mockResolvedValue("The GitHub Issues connection can't see that repository.")
    const res = await put({ failedTestRepositoryId: '999' })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe("The GitHub Issues connection can't see that repository.")
    expect(appState.updateOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('clears the pick on None without asking GitHub', async () => {
    appState.updateOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1' })
    const res = await put({ failedTestRepositoryId: '' })
    expect(res.status).toBe(200)
    expect(itState.checkFailedTestRepository).not.toHaveBeenCalled()
    expect(appState.updateOneByIdInWorkspace.mock.calls[0][2]).toMatchObject({ failedTestRepositoryId: null })
  })

  it('never writes a token onto an app', async () => {
    appState.updateOneByIdInWorkspace.mockResolvedValue({ _id: 'app-1' })
    await put({ name: 'Shop', issueTracking: { provider: 'github', token: 'ghp_x', repo: 'a/b' } })
    expect(appState.updateOneByIdInWorkspace.mock.calls[0][2]).not.toHaveProperty('issueTracking')
  })
})

describe('POST / — the failed-test repository on create', () => {
  const post = (body: unknown) => fetch(`${baseUrl}/api/workspaces/ws-1/applications`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })

  it('saves a repository the connection can see', async () => {
    itState.checkFailedTestRepository.mockResolvedValue(null)
    appState.create.mockResolvedValue({ _id: 'app-2' })
    const res = await post({ name: 'Shop', failedTestRepositoryId: '123' })
    expect(res.status).toBe(201)
    expect(itState.checkFailedTestRepository).toHaveBeenCalledWith('ws-1', '123')
    expect(appState.create.mock.calls[0][0]).toMatchObject({ name: 'Shop', failedTestRepositoryId: '123', workspaceId: 'ws-1' })
  })

  it("refuses a repository the connection can't see, and creates nothing", async () => {
    itState.checkFailedTestRepository.mockResolvedValue("The GitHub Issues connection can't see that repository.")
    const res = await post({ name: 'Shop', failedTestRepositoryId: '999' })
    expect(res.status).toBe(400)
    expect(appState.create).not.toHaveBeenCalled()
  })

  it('never saves a token onto a new app', async () => {
    appState.create.mockResolvedValue({ _id: 'app-2' })
    await post({ name: 'Shop', issueTracking: { provider: 'github', token: 'ghp_x', repo: 'a/b' } })
    expect(appState.create.mock.calls[0][0]).not.toHaveProperty('issueTracking')
  })
})

describe('PUT /:id and POST / — field names only', () => {
  const send = (method: string, path: string, body: unknown) => fetch(`${baseUrl}/api/workspaces/ws-1/applications${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })

  it.each([
    ['an operator', { $set: { failedTestRepositoryId: '999', issueTracking: { provider: 'github', token: 'x', repo: 'a/b' } } }],
    ['a dotted path', { 'issueTracking.token': 'x' }],
  ])('refuses %s on update, before any check or write', async (_label, body) => {
    const res = await send('PUT', '/app-1', body)
    expect(res.status).toBe(400)
    expect(itState.checkFailedTestRepository).not.toHaveBeenCalled()
    expect(appState.updateOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it.each([
    ['an operator', { name: 'Shop', $set: { failedTestRepositoryId: '999' } }],
    ['a dotted path', { name: 'Shop', 'issueTracking.token': 'x' }],
  ])('refuses %s on create, before any write', async (_label, body) => {
    const res = await send('POST', '', body)
    expect(res.status).toBe(400)
    expect(appState.create).not.toHaveBeenCalled()
  })
})

describe('issue list — the reason an empty page gives', () => {
  const APP = { _id: 'app-1', workspaceId: 'ws-1', name: 'A' }
  const TYPES = {
    connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
    requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20'],
  }
  const LABELS = {
    connectionId: 'c-1', projectKeys: ['101'], classificationScheme: 'label',
    requirementLabelIds: ['R'], defectLabelIds: ['D'],
  }
  type Page = {
    issues: Array<{ externalId: string }>
    nextCursor?: string
    emptyReason?: { code: string; message: string; countWithoutFilter?: number }
  }
  const list = async (query = ''): Promise<Page> => {
    const res = await fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/issues${query}`)
    expect(res.status).toBe(200)
    return (await res.json()) as Page
  }

  it('says nothing is sorted, without asking the tracker', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({
      ...APP, issueSource: { connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType' },
    })
    const body = await list()
    expect(body.issues).toEqual([])
    expect(body.emptyReason?.code).toBe('nothing_sorted')
    expect(body.emptyReason?.message).toMatch(/No issue types are set as requirements or defects/)
    expect(itState.listIssues).not.toHaveBeenCalled()
  })

  it('says the saved filter matches nothing, with the count the same scope gives without it', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: { ...TYPES, scopeFilter: 'labels = "gone"' } })
    itState.validateScopeFilter.mockResolvedValue({ ok: true, count: 7 })
    const body = await list()
    expect(body.emptyReason).toMatchObject({ code: 'filter_matches_none', countWithoutFilter: 7 })
    expect(itState.validateScopeFilter).toHaveBeenCalledWith('c-1', 'ws-1', {
      projectKeys: ['PROJ'], issueTypeIds: ['10', '20'], scopeFilter: '',
    })
  })

  it('still gives the reason when the tracker cannot count, or the count fails', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: { ...TYPES, scopeFilter: 'labels = "gone"' } })
    itState.validateScopeFilter.mockResolvedValueOnce({ ok: false, reason: 'busy', message: 'wait' })
    const busy = await list()
    expect(busy.emptyReason?.code).toBe('filter_matches_none')
    expect(busy.emptyReason).not.toHaveProperty('countWithoutFilter')
    itState.validateScopeFilter.mockRejectedValueOnce(new Error('[jira] validateScopeFilter: 500'))
    const failed = await list()
    expect(failed.emptyReason?.code).toBe('filter_matches_none')
  })

  it('says there are no issues when no filter is saved, and counts nothing', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: TYPES })
    expect((await list()).emptyReason?.code).toBe('no_issues')
    expect(itState.validateScopeFilter).not.toHaveBeenCalled()
  })

  it('blames the search text when there is one', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: { ...TYPES, scopeFilter: 'labels = "web"' } })
    expect((await list('?q=checkout')).emptyReason?.code).toBe('search_matches_none')
  })

  it('gives no reason for an empty page that has a next page, or a later page', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: { ...TYPES, scopeFilter: 'labels = "web"' } })
    itState.listIssues.mockResolvedValueOnce({ issues: [], nextCursor: 'next' })
    expect(await list()).not.toHaveProperty('emptyReason')
    itState.listIssues.mockResolvedValueOnce({ issues: [], nextCursor: undefined })
    expect(await list('?cursor=page-2')).not.toHaveProperty('emptyReason')
  })

  it("says a label tracker's page carried no sorted label, and keeps the next page", async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: LABELS })
    const unsorted = (id: string) => ({
      externalId: id, displayKey: `acme/web#${id}`, type: { id: '', name: '' }, labels: [{ id: 'X', name: 'chore' }],
    })
    itState.listIssues.mockResolvedValue({ issues: [unsorted('1'), unsorted('2')], nextCursor: 'next' })
    const body = await list()
    expect(body.issues).toEqual([])
    expect(body.nextCursor).toBe('next')
    expect(body.emptyReason?.code).toBe('no_sorted_labels')
    expect(body.emptyReason?.message).toMatch(/There are more pages to read\.$/)
  })

  it('gives no reason when the page has issues', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: TYPES })
    itState.listIssues.mockResolvedValue({
      issues: [{ externalId: '1', displayKey: 'PROJ-1', type: { id: '10', name: 'Story' }, labels: [] }],
    })
    const body = await list()
    expect(body.issues).toHaveLength(1)
    expect(body).not.toHaveProperty('emptyReason')
  })
})

describe('PATCH /:id/issue-source/scope-filter — save only the filter', () => {
  const APP = { _id: 'app-1', workspaceId: 'ws-1', name: 'A' }
  const SAVED = {
    connectionId: 'c-1', projectKeys: ['PROJ'], classificationScheme: 'issueType',
    requirementIssueTypeIds: ['10'], defectIssueTypeIds: ['20'], scopeFilter: 'labels = "web"',
  }
  const save = (body: unknown) => fetch(`${baseUrl}/api/workspaces/ws-1/applications/app-1/issue-source/scope-filter`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })

  beforeEach(() => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: SAVED })
    appState.setIssueSourceScopeFilter.mockImplementation(async (_id: string, _ws: string, f: string | undefined) =>
      ({ ...APP, issueSource: { ...SAVED, scopeFilter: f } }))
  })

  it('checks the new filter against the saved scope, then writes only the filter', async () => {
    itState.validateScopeFilter.mockResolvedValue({ ok: true, count: 4 })
    const res = await save({ scopeFilter: '  labels = "app"  ' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ issueSource: { scopeFilter: 'labels = "app"' }, filterMatchCount: 4 })
    expect(itState.validateScopeFilter).toHaveBeenCalledWith('c-1', 'ws-1', {
      projectKeys: ['PROJ'], issueTypeIds: ['10', '20'], scopeFilter: 'labels = "app"',
    })
    expect(appState.setIssueSourceScopeFilter).toHaveBeenCalledWith('app-1', 'ws-1', 'labels = "app"', { resetSyncPosition: true, scopeVersion: 0 })
    // Never the full save, which writes every field from the read.
    expect(appState.applyUpdateOperatorsByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('warns on a filter that matches nothing today, and still saves it', async () => {
    itState.validateScopeFilter.mockResolvedValue({ ok: true, count: 0 })
    const res = await save({ scopeFilter: 'fixVersion = "2027.1"' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ filterMatchCount: 0, filterWarning: 'This filter matches 0 issues right now.' })
  })

  it('keeps the sync position when the filter text is the same', async () => {
    await save({ scopeFilter: 'labels = "web"' })
    expect(appState.setIssueSourceScopeFilter).toHaveBeenCalledWith('app-1', 'ws-1', 'labels = "web"', { resetSyncPosition: false, scopeVersion: 0 })
  })

  it('clears the filter on empty text, with no check to run', async () => {
    const res = await save({ scopeFilter: '' })
    expect(res.status).toBe(200)
    expect(itState.validateScopeFilter).not.toHaveBeenCalled()
    expect(appState.setIssueSourceScopeFilter).toHaveBeenCalledWith('app-1', 'ws-1', undefined, { resetSyncPosition: true, scopeVersion: 0 })
  })

  it('refuses a filter the tracker rejects, the way the full save does, and writes nothing', async () => {
    itState.validateScopeFilter.mockResolvedValue({ ok: false, reason: 'invalid', message: "Field 'statuz' does not exist." })
    const res = await save({ scopeFilter: 'statuz = x' })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "Field 'statuz' does not exist.", reason: 'invalid' })
    expect(appState.setIssueSourceScopeFilter).not.toHaveBeenCalled()
  })

  it.each([
    ['no scopeFilter', {}],
    ['a scopeFilter that is not text', { scopeFilter: 42 }],
  ])('refuses %s and writes nothing', async (_label, body) => {
    expect((await save(body)).status).toBe(400)
    expect(appState.setIssueSourceScopeFilter).not.toHaveBeenCalled()
  })

  it('refuses an app with no tracker connected, and writes nothing', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP })
    const res = await save({ scopeFilter: 'labels = "web"' })
    expect(res.status).toBe(409)
    expect(appState.setIssueSourceScopeFilter).not.toHaveBeenCalled()
  })

  it('refuses when the connection the app uses is gone', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: { ...SAVED, connectionId: 'c-gone' } })
    const res = await save({ scopeFilter: 'labels = "web"' })
    expect(res.status).toBe(409)
    expect(appState.setIssueSourceScopeFilter).not.toHaveBeenCalled()
  })

  it('writes only while the settings are the version it read', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue({ ...APP, issueSource: SAVED, issueSourceScopeVersion: 5 })
    await save({ scopeFilter: 'labels = "app"' })
    expect(appState.setIssueSourceScopeFilter).toHaveBeenCalledWith('app-1', 'ws-1', 'labels = "app"', { resetSyncPosition: true, scopeVersion: 5 })
  })

  it('says so when the tracker was removed between the read and the write', async () => {
    appState.findOneByIdInWorkspace
      .mockResolvedValueOnce({ ...APP, issueSource: SAVED })
      .mockResolvedValueOnce({ ...APP })
    appState.setIssueSourceScopeFilter.mockResolvedValue(null)
    const res = await save({ scopeFilter: 'labels = "app"' })
    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toBe("This app isn't connected to an issue tracker yet.")
  })

  it('says the settings changed when they were saved while the filter was being checked', async () => {
    appState.findOneByIdInWorkspace
      .mockResolvedValueOnce({ ...APP, issueSource: SAVED, issueSourceScopeVersion: 3 })
      .mockResolvedValueOnce({ ...APP, issueSource: { ...SAVED, connectionId: 'c-2' }, issueSourceScopeVersion: 4 })
    appState.setIssueSourceScopeFilter.mockResolvedValue(null)
    const res = await save({ scopeFilter: 'labels = "app"' })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ reason: 'settings_changed', error: expect.stringMatching(/changed while this filter was being checked/) })
  })

  it('404s for an app outside the workspace', async () => {
    appState.findOneByIdInWorkspace.mockResolvedValue(null)
    expect((await save({ scopeFilter: '' })).status).toBe(404)
  })
})
