/**
 * /api/admin/model-verification route tests.
 *
 * Stubs auth, the targets enumerator, the repository, and `verifyModel`
 * so the route's wire shape can be pinned without provider calls or
 * Mongo. Coverage:
 *
 *   - GET /                — returns row per target + aggregate badge
 *   - GET /                — surfaces persisted-status when present
 *   - POST /:targetId/verify — 404 on unknown target
 *   - POST /:targetId/verify — calls verifyModel + persists + returns
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Auth middleware stub ───────────────────────────────────────────────

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'sa-1', email: 'sa@x.io', isSuperadmin: true }
    next()
  },
  requireSuperadmin: (req: Request, _res: Response, next: NextFunction) => {
    next()
  },
}))

// ── modelVerification module stub ──────────────────────────────────────

const apiState = vi.hoisted(() => ({
  listVerificationTargets: vi.fn(),
  findVerificationTarget: vi.fn(),
  listAllStatuses: vi.fn(),
  findStatusByTargetId: vi.fn(),
  markChecking: vi.fn(),
  verifyModel: vi.fn(),
  candidateAgentTarget: vi.fn(),
  checkCandidateModel: vi.fn(),
}))

vi.mock('@server/application/modelVerification/index.js', () => ({
  listVerificationTargets: apiState.listVerificationTargets,
  findVerificationTarget: apiState.findVerificationTarget,
  listAllStatuses: apiState.listAllStatuses,
  findStatusByTargetId: apiState.findStatusByTargetId,
  markChecking: apiState.markChecking,
  verifyModel: apiState.verifyModel,
  candidateAgentTarget: apiState.candidateAgentTarget,
  checkCandidateModel: apiState.checkCandidateModel,
}))

// ── HTTP harness ───────────────────────────────────────────────────────

let app: Express
let server: ReturnType<typeof createServer> | undefined
let port: number

beforeEach(async () => {
  Object.values(apiState).forEach((m) => m.mockReset())

  const { default: router } = await import('../modelVerification.js')
  app = express()
  app.use(express.json())
  app.use('/api/admin/model-verification', router)

  await new Promise<void>((resolve) => {
    server = createServer(app).listen(0, () => {
      port = (server!.address() as AddressInfo).port
      resolve()
    })
  })
})

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = undefined
  }
})

function url(path: string): string {
  return `http://127.0.0.1:${port}${path}`
}

function makeAgentTarget(targetId: string, displayName: string) {
  return {
    kind: 'agent' as const,
    targetId,
    displayName,
    agentName: 'planner',
    provider: 'openai',
    model: 'gpt-4o-mini',
    modelSpec: 'openai:gpt-4o-mini',
    apiKeyEnvChain: ['OPENAI_API_KEY'],
    apiKeyPreview: 'sk-a…Z9k2',
    apiKeyEnvUsed: 'OPENAI_API_KEY',
    baseUrlEnvChain: ['OPENAI_BASE_URL'],
    modelEnvChain: ['PLANNER_MODEL', 'DEFAULT_MODEL'],
  }
}

// ── Tests ──────────────────────────────────────────────────────────────

describe('GET /api/admin/model-verification', () => {
  it('projects each target with its persisted status', async () => {
    apiState.listVerificationTargets.mockReturnValue([
      makeAgentTarget('agent:planner', 'Planner'),
    ])
    apiState.listAllStatuses.mockResolvedValue([
      {
        targetId: 'agent:planner',
        state: 'working',
        latencyMs: 120,
        lastCheckedAt: new Date('2026-06-09T00:00:00Z'),
        lastSuccessAt: new Date('2026-06-09T00:00:00Z'),
      },
    ])

    const res = await fetch(url('/api/admin/model-verification'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      targets: Array<{
        targetId: string
        displayName: string
        status: { state: string } | null
      }>
      anyNotWorking: boolean
    }
    expect(body.targets).toHaveLength(1)
    expect(body.targets[0].displayName).toBe('Planner')
    expect(body.targets[0].status?.state).toBe('working')
    expect(body.anyNotWorking).toBe(false)
  })

  it('flags anyNotWorking true for a genuine failure that will show a fix note', async () => {
    apiState.listVerificationTargets.mockReturnValue([
      makeAgentTarget('agent:planner', 'Planner'),
      makeAgentTarget('agent:generator', 'Generator'),
    ])
    apiState.listAllStatuses.mockResolvedValue([
      {
        targetId: 'agent:planner',
        state: 'working',
        latencyMs: 100,
      },
      {
        // A genuine failure: the check ran against the currently
        // assigned model/provider (so it is not downgraded), the key is set,
        // and a fix message exists, so the Assignments page renders a note.
        targetId: 'agent:generator',
        state: 'notWorking',
        provider: 'openai',
        modelId: 'gpt-4o-mini',
        errorClass: 'auth',
        errorMessage: 'Incorrect API key',
        fixMessage: 'Check OPENAI_API_KEY — the current value was rejected by OpenAI.',
        latencyMs: 230,
      },
    ])

    const res = await fetch(url('/api/admin/model-verification'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { anyNotWorking: boolean }
    expect(body.anyNotWorking).toBe(true)
  })

  it('flags anyNotWorking for a failing local embedding with no key (served locally)', async () => {
    apiState.listVerificationTargets.mockReturnValue([
      {
        kind: 'embedding' as const,
        targetId: 'embedding' as const,
        displayName: 'Embedding model',
        provider: 'openai',
        model: 'local-model',
        modelSpec: 'openai:local-model',
        servedLocally: true,
        expectedDimensions: 384,
        apiKeyEnvChain: ['DEFAULT_EMBEDDING_API_KEY', 'OPENAI_EMBEDDING_API_KEY'],
        apiKeyPreview: null,
        apiKeyEnvUsed: null,
        baseUrlEnvChain: ['DEFAULT_EMBEDDING_BASE_URL', 'OPENAI_EMBEDDING_BASE_URL'],
        modelEnvChain: ['EMBEDDING_MODEL', 'HINT_EMBEDDING_MODEL'],
      },
    ])
    apiState.listAllStatuses.mockResolvedValue([
      {
        // A genuine local failure (e.g. the embeddings container is down): the
        // check ran against the current model/provider and produced a fix
        // message. It has no key, but a local model needs none, so it must
        // still count -- unlike a hosted target with a missing key.
        targetId: 'embedding',
        state: 'notWorking',
        provider: 'openai',
        modelId: 'local-model',
        errorClass: 'network',
        errorMessage: 'cannot reach embeddings',
        fixMessage: 'Check DEFAULT_EMBEDDING_BASE_URL: cannot reach the embedding server.',
        latencyMs: 90,
      },
    ])

    const res = await fetch(url('/api/admin/model-verification'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      anyNotWorking: boolean
      targets: Array<{ servedLocally?: boolean }>
    }
    // servedLocally survives projection, and the served-local failure counts.
    expect(body.targets[0].servedLocally).toBe(true)
    expect(body.anyNotWorking).toBe(true)
  })

  it('does not flag anyNotWorking for a failing target whose API key is unset', async () => {
    // No live key → the Assignments page downgrades this row to "Not checked
    // yet" and shows no fix note, so the shared boolean (sub-nav + discovery
    // dots) must not light either.
    apiState.listVerificationTargets.mockReturnValue([
      { ...makeAgentTarget('agent:generator', 'Generator'), apiKeyPreview: null, apiKeyEnvUsed: null },
    ])
    apiState.listAllStatuses.mockResolvedValue([
      {
        targetId: 'agent:generator',
        state: 'notWorking',
        provider: 'openai',
        modelId: 'gpt-4o-mini',
        errorClass: 'auth',
        fixMessage: 'Check OPENAI_API_KEY — the current value was rejected by OpenAI.',
        latencyMs: 210,
      },
    ])

    const res = await fetch(url('/api/admin/model-verification'))
    const body = (await res.json()) as { anyNotWorking: boolean }
    expect(body.anyNotWorking).toBe(false)
  })

  it('does not flag anyNotWorking for a failing target whose model changed since the check', async () => {
    // The saved failure was checked against a different model than the one now
    // assigned; the page downgrades to "Not checked yet" pending a re-check, so
    // the shared boolean must not light the dots.
    apiState.listVerificationTargets.mockReturnValue([
      makeAgentTarget('agent:generator', 'Generator'), // current model: gpt-4o-mini
    ])
    apiState.listAllStatuses.mockResolvedValue([
      {
        targetId: 'agent:generator',
        state: 'notWorking',
        provider: 'openai',
        modelId: 'gpt-4o', // differs from the current assignment
        errorClass: 'auth',
        fixMessage: 'Check OPENAI_API_KEY — the current value was rejected by OpenAI.',
        latencyMs: 210,
      },
    ])

    const res = await fetch(url('/api/admin/model-verification'))
    const body = (await res.json()) as { anyNotWorking: boolean }
    expect(body.anyNotWorking).toBe(false)
  })

  it('renders status: null for targets that have never been checked', async () => {
    apiState.listVerificationTargets.mockReturnValue([
      makeAgentTarget('agent:planner', 'Planner'),
    ])
    apiState.listAllStatuses.mockResolvedValue([])

    const res = await fetch(url('/api/admin/model-verification'))
    const body = (await res.json()) as { targets: Array<{ status: unknown }> }
    expect(body.targets[0].status).toBeNull()
  })
})

describe('POST /api/admin/model-verification/:targetId/verify', () => {
  it('returns 404 when the target id is unknown', async () => {
    apiState.findVerificationTarget.mockReturnValue(undefined)

    const res = await fetch(url('/api/admin/model-verification/agent:unknown/verify'), {
      method: 'POST',
    })
    expect(res.status).toBe(404)
  })

  it('calls markChecking + verifyModel and returns the freshly persisted row', async () => {
    const target = makeAgentTarget('agent:planner', 'Planner')
    apiState.findVerificationTarget.mockReturnValue(target)
    apiState.verifyModel.mockResolvedValue({ ok: true, latencyMs: 150 })
    apiState.findStatusByTargetId.mockResolvedValue({
      targetId: 'agent:planner',
      state: 'working',
      latencyMs: 150,
      lastCheckedAt: new Date(),
      lastSuccessAt: new Date(),
    })

    const res = await fetch(url('/api/admin/model-verification/agent:planner/verify'), {
      method: 'POST',
    })
    expect(res.status).toBe(200)

    const body = (await res.json()) as { target: { status: { state: string } | null } }
    expect(body.target.status?.state).toBe('working')

    expect(apiState.markChecking).toHaveBeenCalledWith(
      'agent:planner',
      'Planner',
      'agent',
      'gpt-4o-mini',
    )
    expect(apiState.verifyModel).toHaveBeenCalledWith(target)
  })
})

/** A model checked before it is saved. */
describe('POST /check', () => {
  async function post(body: unknown) {
    const res = await fetch(url('/api/admin/model-verification/check'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }

  it('checks the given model for the agent and answers with the spec checked', async () => {
    apiState.candidateAgentTarget.mockReturnValue({ modelSpec: 'ottocloud:openai/gpt-5-6-luna' })
    apiState.checkCandidateModel.mockResolvedValue({ outcome: 'works' })
    const { status, body } = await post({ agent: 'planner', model: ' ottocloud:openai/gpt-5-6-luna ' })
    expect(status).toBe(200)
    expect(body).toEqual({ outcome: 'works', model: 'ottocloud:openai/gpt-5-6-luna' })
    expect(apiState.candidateAgentTarget).toHaveBeenCalledWith('planner', 'ottocloud:openai/gpt-5-6-luna')
  })

  it("checks the agent's default when the model is null", async () => {
    apiState.candidateAgentTarget.mockReturnValue({ modelSpec: 'openai:gpt-5.4-mini' })
    apiState.checkCandidateModel.mockResolvedValue({ outcome: 'unreachable', errorMessage: 'fetch failed' })
    const { body } = await post({ agent: 'dedupJudge', model: null })
    expect(apiState.candidateAgentTarget).toHaveBeenCalledWith('dedupJudge', null)
    expect(body.outcome).toBe('unreachable')
    expect(body.model).toBe('openai:gpt-5.4-mini')
  })

  it('refuses an unknown agent and an empty model, checking nothing', async () => {
    expect((await post({ agent: 'nobody', model: 'openai:gpt-5.4-mini' })).status).toBe(400)
    expect((await post({ agent: 'planner', model: '  ' })).status).toBe(400)
    expect((await post({ agent: 'planner' })).status).toBe(400)
    expect(apiState.checkCandidateModel).not.toHaveBeenCalled()
  })
})
