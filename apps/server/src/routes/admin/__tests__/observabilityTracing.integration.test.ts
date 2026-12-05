/**
 * Saving and trying tracing settings on Global Admin → Observability,
 * against real Mongoose and the real tracing module.
 *
 * Covers what only the whole path shows: secrets are encrypted at rest
 * and never come back in a reply; a secret left out of a save is kept and
 * a removed one falls back to the settings file; a save switches where
 * traces go with no restart; two saves at once end on the values saved
 * last; a refused save changes nothing; every save is in the Audit Log
 * with secrets masked; the two test buttons try the card as it stands
 * against a tool (a local fake) and save nothing.
 *
 * Auth is stubbed (the router's own gate is covered by the unit test).
 * The SDK is never started: the switch works on its own, which is what
 * a save drives.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import http, { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { setTracingEnv, useCleanTracingEnv } from '@server/infrastructure/observability/__tests__/_tracingEnv.js'

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'admin-1', email: 'admin@x.io', isSuperadmin: true }
    next()
  },
  requireSuperadmin: (_req: Request, _res: Response, next: NextFunction) => next(),
}))
vi.mock('@server/application/bi/index.js', () => ({ getRecentRunsWithTraceLinks: vi.fn().mockResolvedValue([]) }))

process.env.MASTER_KEY = Buffer.alloc(32, 'k').toString('base64')

const router = (await import('../observability.js')).default
const { currentTraceSetup, commitTracing, prepareTracing } = await import('@server/infrastructure/observability/otelInit.js')
const { getSavedTracingLayer } = await import('@server/infrastructure/observability/tracingTools.js')

const TEST_DB = 'ottotester-observability-tracing-integration'

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(`mongodb://localhost:27018/${TEST_DB}`, { serverSelectionTimeoutMS: 1500 })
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

// A stand-in tracing tool: answers Phoenix's project list and takes
// traces, or refuses everything when `refuse` is set.
let tool: Server
let toolOrigin = ''
let refuse = false
const received: Array<{ method: string; url: string; auth?: string }> = []

beforeAll(async () => {
  tool = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      received.push({ method: req.method ?? '', url: req.url ?? '', ...(req.headers.authorization ? { auth: req.headers.authorization } : {}) })
      if (refuse) return void res.writeHead(401).end()
      if (req.url?.startsWith('/v1/projects')) return void res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"data":[]}')
      res.writeHead(200).end()
    })
  })
  await new Promise<void>((resolve) => tool.listen(0, '127.0.0.1', resolve))
  toolOrigin = `http://127.0.0.1:${(tool.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => tool.close(() => resolve()))
})

useCleanTracingEnv()

let server: Server
let base = ''

beforeEach(async () => {
  refuse = false
  received.length = 0
  if (reachable) {
    await mongoose.connection.db!.collection('appsettings').deleteMany({})
    await mongoose.connection.db!.collection('auditEvents').deleteMany({})
  }
  // Start each test from the settings file alone, as the server does.
  commitTracing(prepareTracing(null))
  const app: Express = express()
  app.use(express.json())
  app.use('/api/admin/observability', router)
  server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/observability`
})

afterEach(async () => {
  vi.restoreAllMocks()
  commitTracing(prepareTracing({ tool: 'off', tools: {} }))
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

function put(body: unknown) {
  return fetch(`${base}/tracing`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}
function post(path: string, body: unknown) {
  return fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}
async function storedTracing() {
  const doc = await mongoose.connection.db!.collection('appsettings').findOne({ _id: 'app' as never })
  return doc?.tracing as { tool?: string; tools?: Record<string, { values?: Record<string, string>; secrets?: Record<string, string> }> } | undefined
}

const LANGFUSE = () => ({
  LANGFUSE_BASE_URL: toolOrigin,
  LANGFUSE_PUBLIC_KEY: 'pk-lf-saved',
  LANGFUSE_SECRET_KEY: 'sk-lf-very-secret',
})

describe.skipIf(!reachable)('saving tracing settings', () => {
  it('switches tools with no restart, stores the secret encrypted, and never sends it back', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    setTracingEnv({ PHOENIX_ENDPOINT: toolOrigin })
    commitTracing(prepareTracing(null))
    expect(currentTraceSetup()?.tool.id).toBe('phoenix')

    const res = await put({ tool: 'langfuse', tools: { langfuse: LANGFUSE() } })
    const text = await res.text()
    expect(res.status).toBe(200)
    expect(text).not.toContain('sk-lf-very-secret')
    const reply = JSON.parse(text)
    expect(reply.message).toBe('Saved. New traces go to Langfuse now.')
    expect(reply.tracing).toEqual({ state: 'on', tool: { id: 'langfuse', label: 'Langfuse' } })

    // In use already: the exporter and the values the links read.
    expect(currentTraceSetup()?.tool.id).toBe('langfuse')
    expect(currentTraceSetup()?.values.LANGFUSE_SECRET_KEY).toBe('sk-lf-very-secret')
    expect(getSavedTracingLayer()?.tool).toBe('langfuse')

    // Encrypted at rest; the plain values stay plain.
    const stored = await storedTracing()
    expect(stored?.tool).toBe('langfuse')
    expect(stored?.tools?.langfuse?.values).toEqual({ LANGFUSE_BASE_URL: toolOrigin, LANGFUSE_PUBLIC_KEY: 'pk-lf-saved' })
    expect(stored?.tools?.langfuse?.secrets?.LANGFUSE_SECRET_KEY).toMatch(/^enc:v1:/)

    const page = await (await fetch(base)).text()
    expect(page).not.toContain('sk-lf-very-secret')
    expect(page).not.toContain('enc:v1:')
  })

  it('keeps a secret left out of a save, and falls back to the settings file once it is removed', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    setTracingEnv({ LANGFUSE_SECRET_KEY: 'sk-lf-from-file' })
    await put({ tool: 'langfuse', tools: { langfuse: LANGFUSE() } })

    await put({ tools: { langfuse: { LANGFUSE_PUBLIC_KEY: 'pk-lf-new' } } })
    expect(currentTraceSetup()?.values).toMatchObject({ LANGFUSE_PUBLIC_KEY: 'pk-lf-new', LANGFUSE_SECRET_KEY: 'sk-lf-very-secret' })

    await put({ tools: { langfuse: { LANGFUSE_SECRET_KEY: null } } })
    expect(currentTraceSetup()?.values.LANGFUSE_SECRET_KEY).toBe('sk-lf-from-file')
    expect((await storedTracing())?.tools?.langfuse?.secrets).toBeUndefined()
    const page = await (await fetch(base)).json()
    const secret = page.settings.tools[1].fields.find((f: { name: string }) => f.name === 'LANGFUSE_SECRET_KEY')
    expect(secret.source).toBe('file')
  })

  it('goes back to TRACING_TOOL when the saved choice is cleared, and Off sends nothing', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    setTracingEnv({ TRACING_TOOL: 'phoenix', PHOENIX_ENDPOINT: toolOrigin })
    await put({ tool: 'off' })
    expect(currentTraceSetup()).toBeNull()
    expect((await (await put({ tool: null })).json()).message).toBe('Saved. New traces go to Phoenix now.')
    expect(currentTraceSetup()?.tool.id).toBe('phoenix')
    expect((await storedTracing())?.tool).toBeUndefined()
  })

  it('refuses a chosen tool missing a setting, and changes nothing', async () => {
    const res = await put({ tool: 'langfuse', tools: { langfuse: { LANGFUSE_BASE_URL: toolOrigin } } })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Langfuse needs a Public key and a Secret key before traces can go there. Nothing was saved.')
    expect(await storedTracing()).toBeUndefined()
    expect(currentTraceSetup()).toBeNull()
  })

  it('refuses removing the last key of a tool the settings file picks, and keeps tracing', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    setTracingEnv({ TRACING_TOOL: 'langfuse', LANGFUSE_BASE_URL: toolOrigin, LANGFUSE_PUBLIC_KEY: 'pk-lf-file' })
    await put({ tools: { langfuse: { LANGFUSE_SECRET_KEY: 'sk-lf-very-secret' } } })
    expect(currentTraceSetup()?.tool.id).toBe('langfuse')
    const res = await put({ tools: { langfuse: { LANGFUSE_SECRET_KEY: null } } })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Langfuse needs a Secret key before traces can go there. Nothing was saved.')
    expect(currentTraceSetup()?.tool.id).toBe('langfuse')
    expect((await storedTracing())?.tools?.langfuse?.secrets?.LANGFUSE_SECRET_KEY).toMatch(/^enc:v1:/)
  })

  it('refuses bad values with a fixed message that never repeats what was sent', async () => {
    const bad = await put({ tools: { phoenix: { PHOENIX_HEADERS: '{"Authorization": "Bearer leaked-token"}' } } })
    expect(bad.status).toBe(400)
    const text = await bad.text()
    expect(text).not.toContain('leaked-token')
    expect(JSON.parse(text).error).toBe('Leave Authorization out of the headers. Put the key in API key instead. Nothing was saved.')
    expect((await (await put({ tools: { phoenix: { PHOENIX_ENDPOINT: 'phoenix:6006' } } })).json()).error).toBe(
      'The Phoenix address must start with http:// or https://. Nothing was saved.',
    )
    expect((await put({ tools: { datadog: {} } })).status).toBe(400)
    expect((await put({ tools: { phoenix: { NOT_A_SETTING: 'x' } } })).status).toBe(400)
  })

  it('answers a failed write with a fixed message and leaves the setup as it was', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    setTracingEnv({ PHOENIX_ENDPOINT: toolOrigin })
    commitTracing(prepareTracing(null))
    const before = currentTraceSetup()
    // The read before the write uses the same call: let it through, fail
    // the second one, the write.
    const AppSettings = mongoose.model('AppSettings')
    const original = AppSettings.findOneAndUpdate.bind(AppSettings)
    let calls = 0
    vi.spyOn(AppSettings, 'findOneAndUpdate').mockImplementation(((...args: Parameters<typeof original>) => {
      calls++
      if (calls === 2) throw new Error('E11000 write failed')
      return original(...args)
    }) as typeof original)
    const res = await put({ tool: 'langfuse', tools: { langfuse: LANGFUSE() } })
    const text = await res.text()
    expect(calls).toBe(2)
    expect(res.status).toBe(500)
    expect(JSON.parse(text).error).toBe("Couldn't save, so nothing changed. Try again in a moment.")
    expect(text).not.toContain('E11000')
    expect(currentTraceSetup()).toBe(before)
    expect(await storedTracing()).toBeUndefined()
  })

  it('ends two saves at once on the values saved last', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    setTracingEnv({ PHOENIX_ENDPOINT: toolOrigin })
    await Promise.all([
      put({ tool: 'phoenix', tools: { phoenix: { PHOENIX_PROJECT: 'first' } } }),
      put({ tool: 'phoenix', tools: { phoenix: { PHOENIX_PROJECT: 'second' } } }),
    ])
    const saved = (await storedTracing())?.tools?.phoenix?.values?.PHOENIX_PROJECT
    expect(saved).toMatch(/^(first|second)$/)
    expect(currentTraceSetup()?.values.PHOENIX_PROJECT).toBe(saved)
    expect(currentTraceSetup()?.resource).toEqual({ 'openinference.project.name': saved })
  })

  it('puts the new setup in use as soon as the write lands, before the audit row', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const { auditRepo } = await import('@server/infrastructure/audit/repo.js')
    let inUseWhenAudited: string | null | undefined
    const record = auditRepo.record.bind(auditRepo)
    vi.spyOn(auditRepo, 'record').mockImplementation(async (event) => {
      inUseWhenAudited = currentTraceSetup()?.tool.id ?? null
      return record(event)
    })
    await put({ tool: 'langfuse', tools: { langfuse: LANGFUSE() } })
    expect(inUseWhenAudited).toBe('langfuse')
  })

  it('records each save in the Audit Log with secrets masked', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await put({ tool: 'langfuse', tools: { langfuse: LANGFUSE() } })
    const rows = await mongoose.connection.db!.collection('auditEvents').find({}).toArray()
    expect(rows).toHaveLength(1)
    expect(JSON.stringify(rows[0])).not.toContain('sk-lf-very-secret')
    expect(rows[0]).toMatchObject({
      actorUserId: 'admin-1',
      result: 'success',
      meta: { fieldGroups: ['tracing'], changed: ['tool', 'langfuse.LANGFUSE_BASE_URL', 'langfuse.LANGFUSE_PUBLIC_KEY', 'langfuse.LANGFUSE_SECRET_KEY'] },
      after: { tool: 'langfuse', tools: { langfuse: { LANGFUSE_PUBLIC_KEY: 'pk-lf-saved', LANGFUSE_SECRET_KEY: '[saved]' } } },
    })
  })
})

describe.skipIf(!reachable)('trying a card', () => {
  it('tests the card as it stands, with a saved secret not retyped, and saves nothing', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    setTracingEnv({ PHOENIX_ENDPOINT: 'http://127.0.0.1:9' })
    await put({ tools: { phoenix: { PHOENIX_API_KEY: 'phx-saved-key' } } })
    received.length = 0
    const res = await post('/tracing/phoenix/test-connection', { values: { PHOENIX_ENDPOINT: toolOrigin } })
    expect(await res.json()).toEqual({ ok: true, message: 'Connected to Phoenix.' })
    expect(received[0]).toMatchObject({ method: 'GET', url: '/v1/projects?limit=1', auth: 'Bearer phx-saved-key' })
    // Saved values are untouched.
    expect((await storedTracing())?.tools?.phoenix?.values).toBeUndefined()
  })

  it('answers a refused key with the tool\'s fixed message', async () => {
    refuse = true
    const res = await post('/tracing/langfuse/test-connection', { values: LANGFUSE() })
    expect(await res.json()).toEqual({ ok: false, message: 'Langfuse refused the keys. Check the public and secret key.' })
  })

  it('sends one test trace to the tool without touching the setup in use', async () => {
    const before = currentTraceSetup()
    const res = await post('/tracing/phoenix/test-trace', { values: { PHOENIX_ENDPOINT: toolOrigin, PHOENIX_PROJECT: 'checkout' } })
    expect(await res.json()).toEqual({ ok: true, message: 'Sent "OttoTester test trace". Open Phoenix and look in the "checkout" project.' })
    expect(received.filter((r) => r.method === 'POST' && r.url === '/v1/traces')).toHaveLength(1)
    expect(currentTraceSetup()).toBe(before)
    expect(await storedTracing()).toBeUndefined()
  })

  it('asks for the required fields before trying', async () => {
    const res = await post('/tracing/langfuse/test-connection', { values: { LANGFUSE_BASE_URL: toolOrigin } })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('Fill in Public key and Secret key first.')
    expect((await post('/tracing/datadog/test-connection', {})).status).toBe(404)
  })
})
