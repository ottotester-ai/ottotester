/**
 * Integration test for POST /api/eval/preflight.
 *
 * Stands up a minimal Express app with the eval router mounted +
 * Better Auth so the requireSession middleware behaves identically to
 * production. Covers:
 *   - 401 with no session
 *   - 200 + ok=true when env + body wire every agent to an allowed source
 *   - 200 + ok=false when an agent would inherit
 *   - 400 on a malformed `agentConfig` field
 *
 * Skipped when Mongo @ 27018 isn't reachable (same isolated test mongo
 * the other Better Auth integration tests use).
 */
import express from 'express'
import http from 'node:http'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest'

import {
  createBetterAuth,
  setAuthSingleton,
} from '@server/infrastructure/auth/betterAuth.js'
import evalRouter from '@server/routes/eval.js'
import { __resetResolverDeprecationWarn } from '@server/application/agents/resolveAgentConfig.js'

const TEST_DB = 'ottotester-eval-preflight-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

let server: http.Server
let baseURL: string

const AUTH_ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'DISABLE_EMAIL_VERIFICATION',
  'NODE_ENV',
  'CORS_ORIGINS',
] as const
const MODEL_ENV_KEYS = [
  'DEFAULT_MODEL', 'OPENAI_MODEL',
  'PLANNER_MODEL', 'GENERATOR_MODEL', 'HEALER_MODEL',
  'EXTRACTOR_MODEL', 'SCANNER_MODEL', 'AUDITOR_MODEL',
]
const originalEnv: Partial<Record<string, string | undefined>> = {}

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

beforeAll(async () => {
  if (!mongoReachable) return
  for (const k of AUTH_ENV_KEYS) originalEnv[k] = process.env[k]
  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'y').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'

  await mongoose.connection.db!.dropDatabase()

  const auth = createBetterAuth()
  try {
    setAuthSingleton(auth)
  } catch {
    /* already set by another integration test in the same worker */
  }

  const app = express()
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/auth/')) return next()
    return express.json({ limit: '10mb' })(req, res, next)
  })
  app.all('/api/auth/*splat', toNodeHandler(auth))
  app.use('/api/eval', evalRouter)

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve())
  })
  const port = (server.address() as { port: number }).port
  baseURL = `http://localhost:${port}`
})

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
    // Only restore AUTH_ENV_KEYS when we actually set them in beforeAll.
    // When mongo is unreachable beforeAll short-circuits, so originalEnv
    // for those keys is empty — running the restore would `delete`
    // pre-existing env vars like NODE_ENV from any later test in the
    // same vitest worker.
    for (const k of AUTH_ENV_KEYS) {
      if (originalEnv[k] === undefined) delete process.env[k]
      else process.env[k] = originalEnv[k]
    }
  }
})

beforeEach(() => {
  for (const k of MODEL_ENV_KEYS) {
    originalEnv[k] = process.env[k]
    delete process.env[k]
  }
  __resetResolverDeprecationWarn()
})

afterEach(() => {
  for (const k of MODEL_ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k]
    else process.env[k] = originalEnv[k]
  }
  __resetResolverDeprecationWarn()
})

describe.skipIf(!mongoReachable)('POST /api/eval/preflight', () => {
  const credentials = {
    email: 'eval-preflight@example.test',
    password: 'p@ssw0rd-preflight',
    name: 'Preflight Tester',
  }
  let cookie = ''

  it('setup: sign up and capture the session cookie', async () => {
    const signup = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(credentials),
    })
    expect(signup.status).toBe(200)
    cookie = signup.headers.get('set-cookie')!.split(';')[0]
  })

  it('401 when no session cookie is attached', async () => {
    const res = await fetch(`${baseURL}/api/eval/preflight`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentConfig: {} }),
    })
    expect(res.status).toBe(401)
  })

  it('200 + ok=true when 4-role agentConfig + scanner/extractor env are all set', async () => {
    process.env.SCANNER_MODEL = 'openai:gpt-4o-mini'
    process.env.EXTRACTOR_MODEL = 'openai:gpt-4o-mini'
    const res = await fetch(`${baseURL}/api/eval/preflight`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        agentConfig: {
          planner: { model: 'anthropic:claude-3-5-sonnet-20241022' },
          generator: { model: 'anthropic:claude-3-5-haiku-20241022' },
          healer: { model: 'anthropic:claude-3-5-sonnet-20241022' },
          auditor: { model: 'anthropic:claude-3-5-haiku-20241022' },
        },
      }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as {
      ok: boolean
      perAgent: Array<{ agent: string; ok: boolean; resolved: { modelSource: string } }>
      failures: unknown[]
    }
    expect(body.ok).toBe(true)
    expect(body.failures).toEqual([])
    expect(body.perAgent).toHaveLength(6)
    const sources = new Map(body.perAgent.map(p => [p.agent, p.resolved.modelSource]))
    expect(sources.get('scanner')).toBe('per-agent-env')
    expect(sources.get('planner')).toBe('per-run')
  })

  it('200 + ok=false when scanner has no env var (would inherit from hardcoded)', async () => {
    process.env.EXTRACTOR_MODEL = 'openai:gpt-4o-mini'
    const res = await fetch(`${baseURL}/api/eval/preflight`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        agentConfig: {
          planner: { model: 'anthropic:x' },
          generator: { model: 'anthropic:x' },
          healer: { model: 'anthropic:x' },
          auditor: { model: 'anthropic:x' },
        },
      }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as {
      ok: boolean
      failures: Array<{ agent: string; source: string; reason: string }>
    }
    expect(body.ok).toBe(false)
    expect(body.failures.map(f => f.agent)).toEqual(['scanner'])
    expect(body.failures[0].source).toBe('hardcoded')
    expect(body.failures[0].reason).toMatch(/SCANNER_MODEL/)
  })

  it('400 when agentConfig is a non-object (string)', async () => {
    process.env.SCANNER_MODEL = 'openai:gpt-4o-mini'
    process.env.EXTRACTOR_MODEL = 'openai:gpt-4o-mini'
    const res = await fetch(`${baseURL}/api/eval/preflight`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ agentConfig: 'not-an-object' }),
    })
    expect(res.status).toBe(400)
  })

  it('200 with omitted agentConfig (treated as empty)', async () => {
    process.env.SCANNER_MODEL = 'openai:gpt-4o-mini'
    process.env.EXTRACTOR_MODEL = 'openai:gpt-4o-mini'
    const res = await fetch(`${baseURL}/api/eval/preflight`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as {
      ok: boolean
      failures: Array<{ agent: string }>
    }
    // Four roles missing per-run → fail with hardcoded source.
    expect(body.ok).toBe(false)
    const failedAgents = new Set(body.failures.map(f => f.agent))
    expect(failedAgents.has('planner')).toBe(true)
    expect(failedAgents.has('generator')).toBe(true)
    expect(failedAgents.has('healer')).toBe(true)
    expect(failedAgents.has('auditor')).toBe(true)
    // scanner + extractor still pass via their per-agent env vars.
    expect(failedAgents.has('scanner')).toBe(false)
    expect(failedAgents.has('extractor')).toBe(false)
  })
})
