/**
 * /api/admin/appSettings — GET/PUT round-trip, cascade resolver
 * precedence, audit wiring.
 *
 * Uses a lightweight Express harness like `me.test.ts`: the auth
 * middleware is stubbed at module level so we can pin the caller as a
 * superadmin without standing up Better Auth. The `AppSettings` model
 * is intercepted by `vi.spyOn` so the route's `findOneAndUpdate`
 * lookups can be steered without a live Mongo connection — the same
 * pattern `AppSettings.test.ts` already uses for the cascade tests.
 *
 * Three test blocks:
 *
 *   1. GET — returns the doc + the cascade-resolved snapshot.
 *   2. PUT — validates the body, writes via `findOneAndUpdate`,
 *      refreshes the in-process cache, and records an audit row.
 *      Validation failures fail loud (400), unknown-field omissions
 *      are tolerated, and PUT failure paths leave a `result:'failure'`
 *      audit row from `auditedAction`.
 *   3. Cascade resolvers (doc > env > built-in) — exercise each of
 *      the four field groups against the sync `_setCachedAppSettingsForTests`
 *      hook to pin the four cascade contracts.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Auth middleware stub ───────────────────────────────────────────────
// Every admin-tier route mounts `requireSession` + `requireSuperadmin`.
// We stub both to populate `req.user` and pass through — the real
// middleware is unit-tested elsewhere; here we want to drive the route
// handler directly.

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'sa-1', email: 'sa@x.io', isSuperadmin: true }
    next()
  },
  requireSuperadmin: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'sa-1', email: 'sa@x.io', isSuperadmin: true }
    next()
  },
}))

// ── Audit stub ─────────────────────────────────────────────────────────
// Pull out a vi.fn so test assertions can introspect the calls.

const auditState = vi.hoisted(() => ({
  record: vi.fn().mockResolvedValue({}),
}))

// Mock the underlying repo.js — `auditedAction` and the audit barrel
// both import `auditRepo` from `./repo.js` directly (the barrel
// re-exports rather than wrapping), so a mock on `repo.js` is the
// single seam that captures every call site. Mocking the barrel only
// catches handlers that import from the barrel — `auditedAction`
// would still hold the real reference and try to hit Mongo.
vi.mock('@server/infrastructure/audit/repo.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/infrastructure/audit/repo.js')
  >('@server/infrastructure/audit/repo.js')
  return {
    ...actual,
    auditRepo: { record: auditState.record, query: vi.fn() },
  }
})

// Imports must follow the mocks so the route resolves to the stubs.
const {
  AppSettings,
  APP_SETTINGS_SINGLETON_ID,
  _setCachedAppSettingsForTests,
  loadAppSettingsCache,
  resolveAgentModelDefault,
  resolveDefaultRunBudgets,
  resolveAgentRuntimeCaps,
  resolveTestSimilarity,
  resolveEmailTemplateOverrides,
} = await import('@server/db/models/AppSettings.js')

const adminAppSettingsRouter = (await import('@server/routes/admin/appSettings.js')).default
const { resolveAgentLlmCallSeconds } = await import('@server/application/agents/resolveAgentConfig.js')

async function startServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const app: Express = express()
  app.use(express.json())
  app.use('/api/admin/appSettings', adminAppSettingsRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/api/admin/appSettings`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  }
}

// Make the model's findOneAndUpdate return a controllable doc shape so
// neither GET nor PUT needs a live Mongo connection.
function mockFindOneAndUpdate(doc: Record<string, unknown>) {
  return vi.spyOn(AppSettings, 'findOneAndUpdate').mockResolvedValue(
    {
      _id: APP_SETTINGS_SINGLETON_ID,
      toObject: () => ({ ...doc, _id: APP_SETTINGS_SINGLETON_ID }),
      createdAt: new Date('2026-05-01'),
      updatedAt: new Date('2026-05-16'),
      ...doc,
    } as unknown as Awaited<ReturnType<typeof AppSettings.findOneAndUpdate>>,
  )
}

beforeEach(() => {
  _setCachedAppSettingsForTests(null)
  auditState.record.mockClear()
  // Wipe env vars the cascade touches so each test controls its own
  // knobs.
  for (const k of [
    'DEFAULT_MODEL', 'OPENAI_MODEL', 'LLM_TEMPERATURE',
    'PLANNER_MODEL', 'PLANNER_TEMPERATURE',
    'GENERATOR_MODEL', 'GENERATOR_TEMPERATURE',
    'HEALER_MODEL', 'HEALER_TEMPERATURE',
    'EXTRACTOR_MODEL', 'EXTRACTOR_TEMPERATURE',
    'SCANNER_MODEL', 'SCANNER_TEMPERATURE',
    'AUDITOR_MODEL', 'AUDITOR_TEMPERATURE',
    'MAX_PLANNER_PER_TEST_ITERATIONS', 'MAX_GENERATOR_PER_TEST_ITERATIONS',
    'MAX_HEALER_PER_ATTEMPT_ITERATIONS',
    'AI_CREDIT_ALLOWANCE_FRACTION',
    'MAX_AGENT_LLM_CALL_SECONDS',
  ]) {
    delete process.env[k]
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  _setCachedAppSettingsForTests(null)
})

// ── GET ────────────────────────────────────────────────────────────────

describe('GET /api/admin/appSettings', () => {
  it('returns the singleton doc plus the resolved snapshot', async () => {
    mockFindOneAndUpdate({
      agentModels: { planner: { provider: 'openai', model: 'gpt-5.4-mini' } },
    })
    _setCachedAppSettingsForTests({
      agentModels: { planner: { provider: 'openai', model: 'gpt-5.4-mini' } },
    })

    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        _id: string
        resolved: {
          agentModels: {
            planner: {
              spec: string | null
              source: string
              model: { spec: string; source: string }
              temperature: { value: number | null; source: string }
            }
            scanner: { source: string }
            analyzer: { source: string }
          }
        }
      }
      expect(body._id).toBe(APP_SETTINGS_SINGLETON_ID)
      // Doc-only tier (top-level spec+source) still reports planner's
      // app-settings value.
      expect(body.resolved.agentModels.planner.spec).toBe('openai:gpt-5.4-mini')
      expect(body.resolved.agentModels.planner.source).toBe('doc')
      // Full-chain model resolver picks the same value but reports the
      // tier label `'app-settings'` (not the legacy `'doc'`).
      expect(body.resolved.agentModels.planner.model).toEqual({
        spec: 'openai:gpt-5.4-mini',
        source: 'app-settings',
      })
      // Temperature is now surfaced per-agent. With no env / no doc
      // temperature pinned, the chain bottoms out at 'unset'.
      expect(body.resolved.agentModels.planner.temperature).toEqual({
        value: null,
        source: 'unset',
      })
      // The widened surface exposes analyzer + scanner — they fall
      // through to env/hardcoded but the keys MUST be present so the
      // frontend doesn't index into undefined.
      expect(body.resolved.agentModels.analyzer.source).toBe('unset')
      expect(body.resolved.agentModels.scanner.source).toBe('unset')
    } finally {
      await close()
    }
  })

  it('reports the agent time limit in effect with its tier, while the other caps stay saved-value only', async () => {
    mockFindOneAndUpdate({})
    type Body = { resolved: { agentRuntimeCaps: Record<string, { value: number | null; source: string }> } }
    const { url, close } = await startServer()
    try {
      const builtIn = (await (await fetch(url)).json()) as Body
      expect(builtIn.resolved.agentRuntimeCaps.llmCallSeconds).toEqual({ value: 180, source: 'builtIn' })
      expect(builtIn.resolved.agentRuntimeCaps.snapshotWindow).toEqual({ value: null, source: 'unset' })

      process.env.MAX_AGENT_LLM_CALL_SECONDS = '120'
      const env = (await (await fetch(url)).json()) as Body
      expect(env.resolved.agentRuntimeCaps.llmCallSeconds).toEqual({ value: 120, source: 'env' })

      _setCachedAppSettingsForTests({ agentRuntimeCaps: { llmCallSeconds: 240 } })
      const saved = (await (await fetch(url)).json()) as Body
      expect(saved.resolved.agentRuntimeCaps.llmCallSeconds).toEqual({ value: 240, source: 'doc' })
    } finally {
      await close()
    }
  })

  it('reports each run budget in force and what an empty box falls back to, next to the saved value alone', async () => {
    mockFindOneAndUpdate({ defaultRunBudgets: { iterationsPerTestCase: 12 } })
    _setCachedAppSettingsForTests({ defaultRunBudgets: { iterationsPerTestCase: 12 } })
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '30'
    type Body = {
      resolved: {
        defaultRunBudgets: Record<string, { value: number | null; source: string }>
        orgDefaultRunBudgets: Record<string, unknown>
      }
    }
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as Body
      expect(body.resolved.defaultRunBudgets.iterationsPerTestCase).toEqual({ value: 12, source: 'doc' })
      expect(body.resolved.defaultRunBudgets.iterationsPerScript).toEqual({ value: null, source: 'unset' })
      expect(body.resolved.orgDefaultRunBudgets).toEqual({
        iterationsPerTestCase: { value: 12, source: 'globalAdmin', ifGlobalAdminCleared: { value: 30, source: 'server' } },
        iterationsPerScript: { value: 50, source: 'builtIn', ifGlobalAdminCleared: { value: 50, source: 'builtIn' } },
        iterationsPerHeal: { value: 10, source: 'builtIn', ifGlobalAdminCleared: { value: 10, source: 'builtIn' } },
      })
    } finally {
      await close()
    }
  })
})

describe('GET /api/admin/appSettings release line', () => {
  const saved = { BUILD_VERSION: process.env.BUILD_VERSION, RELEASE_CHECK_ENABLED: process.env.RELEASE_CHECK_ENABLED }
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  async function readRelease(): Promise<Record<string, unknown>> {
    mockFindOneAndUpdate({
      releaseCheck: {
        latestVersion: 'v1.1.11',
        latestPublishedAt: new Date('2026-11-02T10:00:00Z'),
        checkedAt: new Date('2026-10-28T14:05:00Z'),
        succeededAt: new Date('2026-10-28T14:05:00Z'),
      },
    })
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as { release: Record<string, unknown> }
      return body.release
    } finally {
      await close()
    }
  }

  it('returns what the last check found, for the version panel', async () => {
    process.env.BUILD_VERSION = 'v1.1.10'
    delete process.env.RELEASE_CHECK_ENABLED
    const release = await readRelease()
    expect(release).toMatchObject({
      running: 'v1.1.10',
      latest: { version: 'v1.1.11', publishedAt: '2026-11-02T10:00:00.000Z' },
      checkedAt: '2026-10-28T14:05:00.000Z',
      jobId: 'releaseCheck',
    })
    // "not set up" until the public repository's owner is chosen.
    const { PUBLIC_REPOSITORY, repositoryChosen } = await import('@server/application/scheduling/releaseCheck.js')
    expect(release.state).toBe(repositoryChosen(PUBLIC_REPOSITORY) ? 'newer' : 'not-set-up')
  })

  it('says checking is off when RELEASE_CHECK_ENABLED=false', async () => {
    process.env.BUILD_VERSION = 'v1.1.10'
    process.env.RELEASE_CHECK_ENABLED = 'false'
    expect((await readRelease()).state).toBe('off')
  })
})

describe('GET /api/admin/appSettings with a saved model this install cannot use', () => {
  it('still answers, with the model, so the Models screen can show it and offer a replacement', async () => {
    const { __setAvailabilityForTests, __resetAvailability } = await import(
      '@server/application/modelVerification/availability.js'
    )
    const saved = { ...process.env }
    // OttoCloud set up; OpenRouter has no key, so the saved planner model is
    // unavailable. Before the fix this read threw and answered 500.
    process.env.MODEL_API_KEY_OTTOCLOUD = 'occ_test'
    process.env.MODEL_BASE_URL_OTTOCLOUD = 'https://gw.example/v1'
    delete process.env.MODEL_API_KEY_OPENROUTER
    delete process.env.OPENROUTER_API_KEY
    __setAvailabilityForTests([])
    const models = { planner: { provider: 'openrouter', model: 'openai/gpt-5.6-luna' } }
    mockFindOneAndUpdate({ agentModels: models })
    _setCachedAppSettingsForTests({ agentModels: models })

    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { resolved: { agentModels: { planner: { model: { spec: string } } } } }
      expect(body.resolved.agentModels.planner.model.spec).toBe('openrouter:openai/gpt-5.6-luna')
    } finally {
      await close()
      __resetAvailability()
      process.env = saved
    }
  })
})

// ── PUT ────────────────────────────────────────────────────────────────

describe('PUT /api/admin/appSettings', () => {
  it('writes the validated body, refreshes the cache, and records an audit row on success', async () => {
    // Reflect $set back into the returned doc so the cache reload
    // observes the new value. The route calls findOneAndUpdate TWICE
    // — once for the write ($set populated) and once for the cache
    // refresh via getAppSettings ($setOnInsert only). We only update
    // `lastWritten` on the write to preserve the assertion target.
    let lastWritten: Record<string, unknown> = {}
    const cumulativeDoc: Record<string, unknown> = {}
    const spy = vi.spyOn(AppSettings, 'findOneAndUpdate')
    spy.mockImplementation((async (
      _filter: unknown,
      update: unknown,
    ) => {
      const u = (update ?? {}) as { $set?: Record<string, unknown> }
      if (u.$set) {
        lastWritten = u.$set
        Object.assign(cumulativeDoc, u.$set)
      }
      return {
        _id: APP_SETTINGS_SINGLETON_ID,
        ...cumulativeDoc,
        toObject: () => ({ _id: APP_SETTINGS_SINGLETON_ID, ...cumulativeDoc }),
        createdAt: new Date('2026-05-01'),
        updatedAt: new Date('2026-05-16'),
      }
    }) as unknown as typeof AppSettings.findOneAndUpdate)

    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          defaultRunBudgets: { iterationsPerScript: 12 },
          // Include the agentRuntimeCaps group so the PUT response echo is
          // exercised (it must be present, matching the GET shape).
          agentRuntimeCaps: { snapshotWindow: 2 },
        }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        defaultRunBudgets: { iterationsPerScript: number }
        agentRuntimeCaps: { snapshotWindow: number }
      }
      expect(body.defaultRunBudgets).toEqual({ iterationsPerScript: 12 })
      expect(body.agentRuntimeCaps).toEqual({ snapshotWindow: 2 })
      // The $set should ONLY touch the field groups in the request.
      expect(Object.keys(lastWritten).sort()).toEqual(['agentRuntimeCaps', 'defaultRunBudgets'])

      // Cache refresh propagated the value to the sync resolver.
      expect(resolveDefaultRunBudgets().iterationsPerScript.value).toBe(12)

      // Audit row recorded with the right action / target / meta.
      expect(auditState.record).toHaveBeenCalled()
      const call = auditState.record.mock.calls[0][0] as {
        action: string
        actorUserId: string
        targetType: string
        targetId: string
        result: string
        meta?: { fieldGroups?: string[] }
      }
      expect(call.action).toBe('appSettings.updated')
      expect(call.actorUserId).toBe('sa-1')
      expect(call.targetType).toBe('app_settings')
      expect(call.targetId).toBe(APP_SETTINGS_SINGLETON_ID)
      expect(call.result).toBe('success')
      expect(call.meta?.fieldGroups?.sort()).toEqual(['agentRuntimeCaps', 'defaultRunBudgets'])
    } finally {
      await close()
      // Re-stub loadAppSettingsCache via the cache hook for the next test.
      _setCachedAppSettingsForTests(null)
    }
  })

  it('rejects malformed bodies with 400 and does not write', async () => {
    const spy = vi.spyOn(AppSettings, 'findOneAndUpdate')
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultRunBudgets: { iterationsPerScript: -1 } }),
      })
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/iterationsPerScript/)
      expect(spy).not.toHaveBeenCalled()
      // No audit row on shape-validation failure (the auditedAction
      // wrapper runs only inside the success path).
      expect(auditState.record).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('rejects an agentRuntimeCaps value below its floor with 400 and does not write', async () => {
    const spy = vi.spyOn(AppSettings, 'findOneAndUpdate')
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        // contextSoftTrimChars floor is 1000 — 500 must be rejected.
        body: JSON.stringify({ agentRuntimeCaps: { contextSoftTrimChars: 500 } }),
      })
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/contextSoftTrimChars/)
      expect(spy).not.toHaveBeenCalled()
      expect(auditState.record).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('rejects an agent time limit outside 30–600 seconds with 400 and does not write', async () => {
    const spy = vi.spyOn(AppSettings, 'findOneAndUpdate')
    const { url, close } = await startServer()
    try {
      for (const bad of [29, 601, 2.5, '120']) {
        const res = await fetch(url, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentRuntimeCaps: { llmCallSeconds: bad } }),
        })
        expect(res.status).toBe(400)
        const body = (await res.json()) as { error: string }
        expect(body.error).toMatch(/llmCallSeconds must be an integer from 30 to 600/)
      }
      expect(spy).not.toHaveBeenCalled()
      expect(auditState.record).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('saves an agent time limit at either end of the range, and the runner sees it without a restart', async () => {
    let lastWritten: Record<string, unknown> = {}
    const cumulativeDoc: Record<string, unknown> = {}
    vi.spyOn(AppSettings, 'findOneAndUpdate').mockImplementation((async (_filter: unknown, update: unknown) => {
      const u = (update ?? {}) as { $set?: Record<string, unknown> }
      if (u.$set) {
        lastWritten = u.$set
        Object.assign(cumulativeDoc, u.$set)
      }
      return {
        _id: APP_SETTINGS_SINGLETON_ID,
        ...cumulativeDoc,
        toObject: () => ({ _id: APP_SETTINGS_SINGLETON_ID, ...cumulativeDoc }),
        createdAt: new Date('2026-05-01'),
        updatedAt: new Date('2026-05-16'),
      }
    }) as unknown as typeof AppSettings.findOneAndUpdate)
    process.env.MAX_AGENT_LLM_CALL_SECONDS = '120'
    const { url, close } = await startServer()
    try {
      for (const ok of [30, 600]) {
        const res = await fetch(url, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentRuntimeCaps: { llmCallSeconds: ok } }),
        })
        expect(res.status).toBe(200)
        expect(lastWritten.agentRuntimeCaps).toEqual({ llmCallSeconds: ok })
        // The cache refresh is what the runner reads on its next call.
        expect(resolveAgentLlmCallSeconds()).toEqual({ value: ok, source: 'doc' })
      }
      // Clearing the box sends an empty group: the env value is back in effect.
      const cleared = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentRuntimeCaps: {} }),
      })
      expect(cleared.status).toBe(200)
      expect(resolveAgentLlmCallSeconds()).toEqual({ value: 120, source: 'env' })
    } finally {
      await close()
    }
  })

  it('rejects a testSimilarity threshold outside [0,1] with 400 and does not write', async () => {
    const spy = vi.spyOn(AppSettings, 'findOneAndUpdate')
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ testSimilarity: { duplicateThreshold: 1.4 } }),
      })
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/duplicateThreshold/)
      expect(spy).not.toHaveBeenCalled()
      expect(auditState.record).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('rejects an agentModels spec that parseModelSpec would throw on (typo guard)', async () => {
    // The AppSettings tier wins over env, so a
    // typo'd provider prefix would silently break agent runs at
    // parseModelSpec time. Catch it at PUT validation instead.
    const spy = vi.spyOn(AppSettings, 'findOneAndUpdate')
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentModels: { planner: { provider: 'opnai', model: 'gpt-4o' } },
        }),
      })
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/agentModels\.planner/)
      expect(body.error).toMatch(/opnai:gpt-4o/)
      expect(spy).not.toHaveBeenCalled()
      expect(auditState.record).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('accepts a valid agentModels spec (parseModelSpec succeeds)', async () => {
    // Sanity: the validation gate above shouldn't reject good input.
    const writeResult = {
      _id: APP_SETTINGS_SINGLETON_ID,
      agentModels: { planner: { provider: 'openai', model: 'gpt-4o' } },
      features: {},
      defaultRunBudgets: {},
      emailTemplates: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    vi.spyOn(AppSettings, 'findOneAndUpdate').mockResolvedValue(writeResult as never)
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentModels: { planner: { provider: 'openai', model: 'gpt-4o' } },
        }),
      })
      expect(res.status).toBe(200)
      expect(auditState.record).toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('accepts analyzer + scanner under agentModels (Models-UI widening)', async () => {
    // Pin that the two newly-exposed agents round-trip through the
    // validator. A regression here would mean a legitimate save of
    // either agent's model would 400.
    const writeResult = {
      _id: APP_SETTINGS_SINGLETON_ID,
      agentModels: {
        analyzer: { provider: 'google', model: 'gemini-2.0-flash' },
        scanner: { model: 'gpt-5.4-mini' },
      },
      features: {},
      defaultRunBudgets: {},
      emailTemplates: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    vi.spyOn(AppSettings, 'findOneAndUpdate').mockResolvedValue(writeResult as never)
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentModels: {
            analyzer: { provider: 'google', model: 'gemini-2.0-flash' },
            scanner: { model: 'gpt-5.4-mini' },
          },
        }),
      })
      expect(res.status).toBe(200)
    } finally {
      await close()
    }
  })

  it('accepts a valid temperature in [0, 2] under agentModels', async () => {
    const writeResult = {
      _id: APP_SETTINGS_SINGLETON_ID,
      agentModels: { auditor: { temperature: 0 } },
      features: {},
      defaultRunBudgets: {},
      emailTemplates: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    vi.spyOn(AppSettings, 'findOneAndUpdate').mockResolvedValue(writeResult as never)
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentModels: { auditor: { temperature: 0 } },
        }),
      })
      expect(res.status).toBe(200)
    } finally {
      await close()
    }
  })

  it('rejects out-of-range temperature (negative)', async () => {
    const spy = vi.spyOn(AppSettings, 'findOneAndUpdate')
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentModels: { planner: { temperature: -0.1 } },
        }),
      })
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/temperature/)
      expect(body.error).toMatch(/\[0, 2\]/)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('rejects out-of-range temperature (> 2)', async () => {
    const spy = vi.spyOn(AppSettings, 'findOneAndUpdate')
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentModels: { planner: { temperature: 2.5 } },
        }),
      })
      expect(res.status).toBe(400)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('rejects non-finite temperature (NaN, Infinity)', async () => {
    const spy = vi.spyOn(AppSettings, 'findOneAndUpdate')
    const { url, close } = await startServer()
    try {
      // JSON has no NaN/Infinity literal — must encode as string in body
      // and let the validator type-check.
      const r1 = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: '{"agentModels":{"planner":{"temperature":"not-a-number"}}}',
      })
      expect(r1.status).toBe(400)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('treats undefined/missing temperature as cleared (no override persisted)', async () => {
    // Sending `{ provider, model }` without `temperature` must persist
    // only the model fields — the doc's temperature stays unset and
    // the chain falls through to env.
    let lastWritten: Record<string, unknown> = {}
    vi.spyOn(AppSettings, 'findOneAndUpdate').mockImplementation((async (
      _filter: unknown,
      update: unknown,
    ) => {
      const u = (update ?? {}) as { $set?: Record<string, unknown> }
      if (u.$set) lastWritten = u.$set
      return {
        _id: APP_SETTINGS_SINGLETON_ID,
        ...(u.$set ?? {}),
        toObject: () => ({ _id: APP_SETTINGS_SINGLETON_ID, ...(u.$set ?? {}) }),
        createdAt: new Date(),
        updatedAt: new Date(),
      }
    }) as unknown as typeof AppSettings.findOneAndUpdate)

    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentModels: { planner: { provider: 'openai', model: 'gpt-4o' } },
        }),
      })
      expect(res.status).toBe(200)
      // The PUT now writes via per-agent dot-paths so a save of one
      // agent doesn't wipe the others (see the "preserves other
      // agents" test below). The $set key is `agentModels.planner`
      // (flat dot-path), not nested `agentModels: { planner: ... }`.
      const plannerWrite = lastWritten['agentModels.planner'] as Record<string, unknown>
      expect(plannerWrite.provider).toBe('openai')
      expect(plannerWrite.model).toBe('gpt-4o')
      expect(plannerWrite.temperature).toBeUndefined()
    } finally {
      await close()
    }
  })

  it('uses per-agent dot-path $set so saving one agent does not wipe others', async () => {
    // Regression for the bug where the admin Models page's "save only
    // edited rows" UX combined with a wholesale $set wiped the doc-tier
    // overrides for every unedited agent. Specifically: a save of just
    // scanner would produce `$set: { agentModels: { scanner: ... } }`
    // which REPLACED the entire `agentModels` subdocument, dropping
    // planner / generator / healer / analyzer / auditor / proposer.
    // The user-visible symptom: "scanner changes don't survive a save
    // of another agent" — and on restart, the cache loaded the wiped
    // doc, so the affected agents silently reverted to env defaults.
    //
    // Fix: per-agent dot-path keys (`agentModels.scanner`) so $set only
    // touches the agents in the request body, preserving the rest.
    let lastWritten: Record<string, unknown> = {}
    vi.spyOn(AppSettings, 'findOneAndUpdate').mockImplementation((async (
      _filter: unknown,
      update: unknown,
    ) => {
      const u = (update ?? {}) as { $set?: Record<string, unknown> }
      if (u.$set && Object.keys(u.$set).length > 0) lastWritten = u.$set
      return {
        _id: APP_SETTINGS_SINGLETON_ID,
        toObject: () => ({ _id: APP_SETTINGS_SINGLETON_ID }),
        createdAt: new Date(),
        updatedAt: new Date(),
      }
    }) as unknown as typeof AppSettings.findOneAndUpdate)

    const { url, close } = await startServer()
    try {
      // Single-agent save — only scanner in the body.
      const r1 = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentModels: { scanner: { provider: 'openrouter', model: 'anthropic/claude-haiku-4.5', temperature: 0 } },
        }),
      })
      expect(r1.status).toBe(200)
      // $set should carry ONE flat dot-path key — `agentModels.scanner`
      // — and NOT a nested `agentModels` object.
      expect(Object.keys(lastWritten)).toEqual(['agentModels.scanner'])
      expect(lastWritten['agentModels.scanner']).toEqual({
        provider: 'openrouter',
        model: 'anthropic/claude-haiku-4.5',
        temperature: 0,
      })
      expect(lastWritten.agentModels).toBeUndefined()

      // Multi-agent save — scanner + planner together.
      const r2 = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentModels: {
            scanner: { provider: 'openrouter', model: 'anthropic/claude-haiku-4.5' },
            planner: { provider: 'openai', model: 'gpt-4o' },
          },
        }),
      })
      expect(r2.status).toBe(200)
      expect(Object.keys(lastWritten).sort()).toEqual([
        'agentModels.planner',
        'agentModels.scanner',
      ])
      expect(lastWritten.agentModels).toBeUndefined()
    } finally {
      await close()
    }
  })

  it('empty agentModels in body produces no agentModels $set entries (existing overrides untouched)', async () => {
    // When the operator saves with no dirty rows on the Models page,
    // the frontend sends `agentModels: {}`. The old behavior was a
    // wholesale `$set: { agentModels: {} }` which would clear EVERY
    // override at once. New behavior: empty body → empty per-agent
    // path set → no agentModels keys in $set → every existing
    // override left alone. Pair the empty `agentModels` with a real
    // edit on another field group to confirm the rest of the body
    // still writes normally.
    let lastWritten: Record<string, unknown> = {}
    vi.spyOn(AppSettings, 'findOneAndUpdate').mockImplementation((async (
      _filter: unknown,
      update: unknown,
    ) => {
      const u = (update ?? {}) as { $set?: Record<string, unknown> }
      if (u.$set && Object.keys(u.$set).length > 0) lastWritten = u.$set
      return {
        _id: APP_SETTINGS_SINGLETON_ID,
        toObject: () => ({ _id: APP_SETTINGS_SINGLETON_ID }),
        createdAt: new Date(),
        updatedAt: new Date(),
      }
    }) as unknown as typeof AppSettings.findOneAndUpdate)

    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentModels: {},
          defaultRunBudgets: { iterationsPerScript: 12 },
        }),
      })
      expect(res.status).toBe(200)
      // No agentModels-related keys in $set — the other group wrote through
      // normally.
      expect(Object.keys(lastWritten)).toEqual(['defaultRunBudgets'])
      expect(lastWritten.defaultRunBudgets).toEqual({ iterationsPerScript: 12 })
    } finally {
      await close()
    }
  })

  it('rejects emailTemplates values containing header-injection characters', async () => {
    // senderName flows into the raw `From:`
    // header as `"${name}" <email>`, so CRLF / quotes / backslash
    // would either break the MIME header or smuggle additional
    // headers (classic CRLF injection). subjectPrefix is on the
    // same vector via the Subject header.
    const spy = vi.spyOn(AppSettings, 'findOneAndUpdate')
    const { url, close } = await startServer()
    try {
      // CRLF injection attempt.
      const r1 = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          emailTemplates: { senderName: 'Bad\r\nBcc: attacker@x.io' },
        }),
      })
      expect(r1.status).toBe(400)
      expect((await r1.json() as { error: string }).error).toMatch(/senderName/)

      // Quote / backslash that would break the quoted-string form.
      const r2 = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          emailTemplates: { senderName: 'Bad" \\name' },
        }),
      })
      expect(r2.status).toBe(400)

      // subjectPrefix on the same vector.
      const r3 = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          emailTemplates: { subjectPrefix: 'Prefix\nInjected: x' },
        }),
      })
      expect(r3.status).toBe(400)

      expect(spy).not.toHaveBeenCalled()
      expect(auditState.record).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('accepts ordinary emailTemplates strings (no false positives)', async () => {
    const writeResult = {
      _id: APP_SETTINGS_SINGLETON_ID,
      agentModels: {},
      features: {},
      defaultRunBudgets: {},
      emailTemplates: { senderName: 'OttoTester Admin', subjectPrefix: '[OttoTester]' },
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    vi.spyOn(AppSettings, 'findOneAndUpdate').mockResolvedValue(writeResult as never)
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          emailTemplates: { senderName: 'OttoTester Admin', subjectPrefix: '[OttoTester]' },
        }),
      })
      expect(res.status).toBe(200)
    } finally {
      await close()
    }
  })

  it('records a failure audit row when the underlying write throws', async () => {
    vi.spyOn(AppSettings, 'findOneAndUpdate').mockRejectedValue(new Error('mongo down'))
    const { url, close } = await startServer()
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultRunBudgets: { iterationsPerScript: 12 } }),
      })
      expect(res.status).toBe(500)
      // auditedAction wraps the work in try/catch and records BEFORE
      // re-throwing; the wrapper's safeRecord then swallows audit
      // failures, but on success the record completes.
      expect(auditState.record).toHaveBeenCalled()
      const call = auditState.record.mock.calls[0][0] as {
        result: string
        failureReason?: string
      }
      expect(call.result).toBe('failure')
      expect(call.failureReason).toBe('mongo down')
    } finally {
      await close()
    }
  })
})

// ── Cascade resolvers ─────────────────────────────────────────────────

describe('cascade resolvers — doc > env > built-in (Wave 3 Track D)', () => {
  it('agentModel: doc provider:model takes precedence; cascade signals "unset" when doc is empty', () => {
    _setCachedAppSettingsForTests({
      agentModels: { planner: { provider: 'anthropic', model: 'claude-3-5-sonnet' } },
    })
    expect(resolveAgentModelDefault('planner')).toEqual({
      spec: 'anthropic:claude-3-5-sonnet',
      source: 'doc',
    })
    // Generator was not pinned — fall through.
    expect(resolveAgentModelDefault('generator')).toEqual({ spec: null, source: 'unset' })
  })

  it('agentModel: model-only doc value resolves without a provider prefix', () => {
    _setCachedAppSettingsForTests({
      agentModels: { healer: { model: 'gpt-5.4-mini' } },
    })
    expect(resolveAgentModelDefault('healer')).toEqual({
      spec: 'gpt-5.4-mini',
      source: 'doc',
    })
  })

  it('defaultRunBudgets: doc value wins, unset signals fall-through per field', () => {
    _setCachedAppSettingsForTests({
      defaultRunBudgets: { iterationsPerTestCase: 7 },
    })
    const r = resolveDefaultRunBudgets()
    expect(r.iterationsPerTestCase).toEqual({ value: 7, source: 'doc' })
    expect(r.iterationsPerScript).toEqual({ value: null, source: 'unset' })
    expect(r.iterationsPerHeal).toEqual({ value: null, source: 'unset' })
  })

  it('defaultRunBudgets: rejects non-positive / non-integer doc values (defensive)', () => {
    _setCachedAppSettingsForTests({
      defaultRunBudgets: {
        iterationsPerTestCase: 0,
        iterationsPerScript: -3,
        iterationsPerHeal: 4.5,
      },
    })
    const r = resolveDefaultRunBudgets()
    expect(r.iterationsPerTestCase).toEqual({ value: null, source: 'unset' })
    expect(r.iterationsPerScript).toEqual({ value: null, source: 'unset' })
    expect(r.iterationsPerHeal).toEqual({ value: null, source: 'unset' })
  })

  it('agentRuntimeCaps: doc value wins, unset signals fall-through per field', () => {
    _setCachedAppSettingsForTests({
      agentRuntimeCaps: { snapshotWindow: 2 },
    })
    const r = resolveAgentRuntimeCaps()
    expect(r.snapshotWindow).toEqual({ value: 2, source: 'doc' })
    expect(r.contextSoftTrimChars).toEqual({ value: null, source: 'unset' })
    expect(r.generatorRetryBudget).toEqual({ value: null, source: 'unset' })
  })

  it('agentRuntimeCaps: rejects non-positive / non-integer doc values (defensive)', () => {
    _setCachedAppSettingsForTests({
      agentRuntimeCaps: { snapshotWindow: 0, contextSoftTrimChars: -5, generatorRetryBudget: 2.5 },
    })
    const r = resolveAgentRuntimeCaps()
    expect(r.snapshotWindow).toEqual({ value: null, source: 'unset' })
    expect(r.contextSoftTrimChars).toEqual({ value: null, source: 'unset' })
    expect(r.generatorRetryBudget).toEqual({ value: null, source: 'unset' })
  })

  it('testSimilarity: doc value wins; out-of-range treated as unset', () => {
    _setCachedAppSettingsForTests({ testSimilarity: { duplicateThreshold: 0.95 } })
    expect(resolveTestSimilarity().duplicateThreshold).toEqual({ value: 0.95, source: 'doc' })
    _setCachedAppSettingsForTests({ testSimilarity: { duplicateThreshold: 1.5 } })
    expect(resolveTestSimilarity().duplicateThreshold).toEqual({ value: null, source: 'unset' })
    _setCachedAppSettingsForTests({})
    expect(resolveTestSimilarity().duplicateThreshold).toEqual({ value: null, source: 'unset' })
  })

  it('emailTemplates: trimmed string wins over null/empty', () => {
    _setCachedAppSettingsForTests({
      emailTemplates: { subjectPrefix: '  [Staging]  ', senderName: '' },
    })
    const r = resolveEmailTemplateOverrides()
    expect(r.subjectPrefix).toEqual({ value: '[Staging]', source: 'doc' })
    expect(r.senderName).toEqual({ value: null, source: 'unset' })
  })

  it('cache hooks: getCachedAppSettings returns null until loadAppSettingsCache runs', async () => {
    // Reset cache and rebuild via the production path so the cache
    // contract is exercised end-to-end (not just via the test-only
    // setter).
    _setCachedAppSettingsForTests(null)
    vi.spyOn(AppSettings, 'findOneAndUpdate').mockResolvedValue({
      _id: APP_SETTINGS_SINGLETON_ID,
      toObject: () => ({
        _id: APP_SETTINGS_SINGLETON_ID,
        defaultRunBudgets: { iterationsPerScript: 9 },
      }),
    } as unknown as Awaited<ReturnType<typeof AppSettings.findOneAndUpdate>>)

    // Before load: cascade should fall through to env / built-in.
    expect(resolveDefaultRunBudgets().iterationsPerScript.source).not.toBe('doc')

    await loadAppSettingsCache()
    expect(resolveDefaultRunBudgets().iterationsPerScript).toEqual({ value: 9, source: 'doc' })
  })
})

// ── "Links OttoTester can read" (referenceDocLinks) ────────────────────

describe('referenceDocLinks — which sites reference-doc links can reach', () => {
  const ENV = 'REFERENCE_DOC_LINK_INTERNAL_ADDRESSES'
  const savedEnv = process.env[ENV]
  beforeEach(() => {
    delete process.env[ENV]
  })
  afterEach(() => {
    if (savedEnv === undefined) delete process.env[ENV]
    else process.env[ENV] = savedEnv
  })

  /** A write-through fake: `$set` lands in the doc both reads return. */
  function writeThroughDoc() {
    const doc: Record<string, unknown> = {}
    const writes: Array<Record<string, unknown>> = []
    vi.spyOn(AppSettings, 'findOneAndUpdate').mockImplementation((async (_f: unknown, update: unknown) => {
      const set = (update as { $set?: Record<string, unknown> }).$set
      if (set) {
        writes.push(set)
        Object.assign(doc, set)
      }
      return {
        _id: APP_SETTINGS_SINGLETON_ID,
        ...doc,
        toObject: () => ({ _id: APP_SETTINGS_SINGLETON_ID, ...doc }),
        createdAt: new Date('2026-05-01'),
        updatedAt: new Date('2026-05-16'),
      }
    }) as unknown as typeof AppSettings.findOneAndUpdate)
    return { doc, writes }
  }

  async function put(body: unknown): Promise<globalThis.Response> {
    const { url, close } = await startServer()
    try {
      return await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    } finally {
      await close()
    }
  }

  async function getResolved(): Promise<Record<string, unknown>> {
    const { url, close } = await startServer()
    try {
      const body = (await (await fetch(url)).json()) as { resolved: { referenceDocLinks: Record<string, unknown> } }
      return body.resolved.referenceDocLinks
    } finally {
      await close()
    }
  }

  it('GET: with nothing set, the choice is the built-in "blocked" and the lists are empty', async () => {
    mockFindOneAndUpdate({})
    expect(await getResolved()).toEqual({
      internalAddresses: { value: 'blocked', source: 'builtIn' },
      defaultInternalAddresses: 'blocked',
      alwaysAllow: [],
      neverRead: [],
    })
  })

  it('GET: the install setting is the starting value, and what Reset fills in', async () => {
    process.env[ENV] = 'allowed'
    mockFindOneAndUpdate({})
    expect(await getResolved()).toMatchObject({
      internalAddresses: { value: 'allowed', source: 'env' },
      defaultInternalAddresses: 'allowed',
    })
  })

  it('GET: a saved choice wins over the install setting', async () => {
    process.env[ENV] = 'allowed'
    mockFindOneAndUpdate({ referenceDocLinks: { internalAddresses: 'blocked', alwaysAllow: ['wiki.corp.local'] } })
    expect(await getResolved()).toMatchObject({
      internalAddresses: { value: 'blocked', source: 'doc' },
      defaultInternalAddresses: 'allowed',
      alwaysAllow: ['wiki.corp.local'],
    })
  })

  it('PUT: saves the cleaned lists, echoes them, and records the change in the audit log', async () => {
    const { writes } = writeThroughDoc()
    const res = await put({
      referenceDocLinks: {
        internalAddresses: 'allowed',
        alwaysAllow: ['Wiki.Corp.Local', '', '  docs-*.corp.local ', '10.20.0.0/16'],
        neverRead: ['hr.corp.local'],
      },
    })
    expect(res.status).toBe(200)
    const saved = {
      internalAddresses: 'allowed',
      alwaysAllow: ['wiki.corp.local', 'docs-*.corp.local', '10.20.0.0/16'],
      neverRead: ['hr.corp.local'],
    }
    expect(writes[0]).toEqual({ referenceDocLinks: saved })
    expect(((await res.json()) as { referenceDocLinks: unknown }).referenceDocLinks).toEqual(saved)
    const call = auditState.record.mock.calls[0]![0] as { action: string; result: string; meta?: { fieldGroups?: string[] } }
    expect(call.action).toBe('appSettings.updated')
    expect(call.result).toBe('success')
    expect(call.meta?.fieldGroups).toEqual(['referenceDocLinks'])
  })

  it('PUT: a null choice clears the saved one, so the install setting applies again', async () => {
    const { writes } = writeThroughDoc()
    const res = await put({ referenceDocLinks: { internalAddresses: null, alwaysAllow: [], neverRead: [] } })
    expect(res.status).toBe(200)
    expect(writes[0]).toEqual({ referenceDocLinks: {} })
  })

  it('PUT: refuses a line that is not a site, naming it without the password, and saves nothing', async () => {
    const spy = vi.spyOn(AppSettings, 'findOneAndUpdate')
    const res = await put({
      referenceDocLinks: {
        internalAddresses: 'blocked',
        alwaysAllow: ['wiki.corp.local', '10.20.0.0/16', 'https://admin:s3cret@docs.corp.local/specs/login'],
      },
    })
    expect(res.status).toBe(400)
    const { error } = (await res.json()) as { error: string }
    expect(error).toBe(
      'Always allow, line 3, isn\'t a site: "https://docs.corp.local/specs/login". Write just the name, like docs.corp.local.',
    )
    expect(error).not.toMatch(/s3cret/)
    expect(spy).not.toHaveBeenCalled()
    expect(auditState.record).not.toHaveBeenCalled()
  })

  it('PUT: refuses a malformed range on Never read', async () => {
    vi.spyOn(AppSettings, 'findOneAndUpdate')
    const res = await put({ referenceDocLinks: { neverRead: ['10.20.0.0/40'] } })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toMatch(/^Never read, line 1, isn't a site: "10\.20\.0\.0\/40"\./)
  })

  it('PUT: refuses a choice other than blocked or allowed', async () => {
    vi.spyOn(AppSettings, 'findOneAndUpdate')
    const res = await put({ referenceDocLinks: { internalAddresses: 'open' } })
    expect(res.status).toBe(400)
  })

  it('the install setting refuses any value other than blocked or allowed, naming the setting', async () => {
    const { readInternalAddressesEnv } = await import('@server/db/models/AppSettings.js')
    process.env[ENV] = 'open'
    expect(() => readInternalAddressesEnv()).toThrow(/REFERENCE_DOC_LINK_INTERNAL_ADDRESSES/)
    process.env[ENV] = '  Allowed '
    expect(readInternalAddressesEnv()).toBe('allowed')
    process.env[ENV] = ''
    expect(readInternalAddressesEnv()).toBeUndefined()
  })
})
