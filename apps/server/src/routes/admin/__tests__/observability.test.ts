/**
 * /api/admin/observability route tests.
 *
 * The status comes from the real observability module reading the
 * settings (so `TRACING_TOOL` is exercised end to end); the run list is
 * stubbed at the analytics service, whose own tests cover the links.
 * The auth middleware is stubbed: a request marked as not a superadmin
 * is turned away, which shows the router applies the gate itself.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setTracingEnv, useCleanTracingEnv } from '@server/infrastructure/observability/__tests__/_tracingEnv.js'
import { TRACING_TOOLS } from '@server/infrastructure/observability/tracingTools.js'
import type { TracingToolAdapter } from '@server/infrastructure/observability/provider.js'

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (_req: Request, _res: Response, next: NextFunction) => next(),
  requireSuperadmin: (req: Request, res: Response, next: NextFunction) => {
    if (req.headers['x-test-not-superadmin']) {
      res.status(403).json({ error: 'Superadmin only' })
      return
    }
    next()
  },
}))

const runsFn = vi.hoisted(() => vi.fn())
vi.mock('@server/application/bi/index.js', () => ({ getRecentRunsWithTraceLinks: runsFn }))

import router, { OBSERVABILITY_RUN_LIMIT } from '../observability.js'

useCleanTracingEnv()

let server: Server
let base = ''

beforeEach(async () => {
  runsFn.mockReset()
  runsFn.mockResolvedValue([])
  const app: Express = express()
  app.use(express.json())
  app.use('/api/admin/observability', router)
  server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/observability`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('GET /api/admin/observability', () => {
  it('says which tool traces go to, and lists the newest runs with their links', async () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse', LANGFUSE_BASE_URL: 'http://l.test', LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' })
    const row = {
      runId: 'run-1', completedAt: '2026-11-14T12:00:00.000Z', runType: 'discovery',
      testsPassed: 7, testsFailed: 0, testsSkipped: 0, hasTrace: true,
      traceLink: { label: 'Phoenix', url: 'http://localhost:6006/projects/p/traces/t' },
    }
    runsFn.mockResolvedValue([row])
    const res = await fetch(base)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({
      tracing: { state: 'on', tool: { id: 'langfuse', label: 'Langfuse' } },
      setting: 'TRACING_TOOL',
      choices: ['phoenix', 'langfuse', 'off'],
      runs: [row],
    })
    expect(runsFn).toHaveBeenCalledWith(OBSERVABILITY_RUN_LIMIT)
    expect(OBSERVABILITY_RUN_LIMIT).toBe(50)
  })

  it('gives a third tool added to the list its card, and checks its values on save, with no other change', async () => {
    const third: TracingToolAdapter = {
      id: 'thirdtool',
      label: 'Third tool',
      settings: [
        { name: 'THIRDTOOL_ADDRESS', required: true, secret: false, url: true, headers: false, label: 'Third tool address', help: 'Where traces go.' },
        { name: 'THIRDTOOL_TOKEN', required: true, secret: true, url: false, headers: false, label: 'Token', help: 'Its token.' },
      ],
      destination: (v) => ({ url: `${v.THIRDTOOL_ADDRESS}/traces`, headers: {} }),
      recordScores: 'not supported',
      traceUrl: 'none',
      testConnection: async () => ({ ok: true }),
      refusedMessage: 'Third tool refused the token.',
      testTraceHint: () => 'Open Third tool.',
    }
    const list = TRACING_TOOLS as TracingToolAdapter[]
    list.push(third)
    try {
      const body = await (await fetch(base)).json()
      const card = body.settings.tools.find((t: { id: string }) => t.id === 'thirdtool')
      expect(card.label).toBe('Third tool')
      expect(card.fields.map((f: { label: string }) => f.label)).toEqual(['Third tool address', 'Token'])
      const res = await fetch(`${base}/tracing`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tools: { thirdtool: { THIRDTOOL_ADDRESS: 'not an address' } } }),
      })
      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('The Third tool address must start with http:// or https://. Nothing was saved.')
    } finally {
      list.pop()
    }
  })

  it('draws one card per tool from its settings list, with each field\'s source and no secret', async () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse', LANGFUSE_BASE_URL: 'http://l.test', LANGFUSE_PUBLIC_KEY: 'pk-lf-file', LANGFUSE_SECRET_KEY: 'sk-lf-file-secret' })
    const res = await fetch(base)
    const text = await res.text()
    expect(text).not.toContain('sk-lf-file-secret')
    const { settings } = JSON.parse(text)
    expect(settings.choice).toEqual({ value: 'langfuse', source: 'file', fileValue: 'langfuse' })
    expect(settings.tools.map((t: { id: string }) => t.id)).toEqual(['phoenix', 'langfuse'])
    const langfuse = settings.tools[1]
    expect(langfuse.inUse).toBe(true)
    expect(langfuse.fields.map((f: { name: string }) => f.name)).toEqual([
      'LANGFUSE_BASE_URL', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'LANGFUSE_PUBLIC_URL',
    ])
    expect(langfuse.fields[1]).toMatchObject({ label: 'Public key', required: true, secret: false, source: 'file', value: 'pk-lf-file', fileValue: 'pk-lf-file' })
    // A secret carries its source only.
    expect(langfuse.fields[2]).toEqual(expect.objectContaining({ secret: true, source: 'file' }))
    expect(langfuse.fields[2]).not.toHaveProperty('value')
    expect(langfuse.fields[2]).not.toHaveProperty('fileValue')
    expect(langfuse.fields[3].source).toBe('unset')
    expect(settings.tools[0].inUse).toBe(false)
  })

  it('says tracing is off when no tool is set up', async () => {
    const body = await (await fetch(base)).json()
    expect(body.tracing).toEqual({ state: 'off' })
  })

  it('names the settings a named tool is missing', async () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse', LANGFUSE_BASE_URL: 'http://l.test', LANGFUSE_PUBLIC_KEY: 'pk' })
    const body = await (await fetch(base)).json()
    expect(body.tracing).toEqual({
      state: 'missing',
      tool: { id: 'langfuse', label: 'Langfuse' },
      missing: ['LANGFUSE_SECRET_KEY'],
    })
  })

  it('turns away anyone who is not a superadmin', async () => {
    const res = await fetch(base, { headers: { 'x-test-not-superadmin': '1' } })
    expect(res.status).toBe(403)
    expect(runsFn).not.toHaveBeenCalled()
  })

  it('answers in plain words when the run list cannot be read', async () => {
    runsFn.mockRejectedValue(new Error('mongo down'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await fetch(base)
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Could not load the Observability page. Try again in a moment.' })
  })
})
