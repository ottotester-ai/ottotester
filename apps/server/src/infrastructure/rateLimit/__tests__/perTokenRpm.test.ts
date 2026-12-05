/**
 * Unit tests for the per-token RPM rate limiter.
 */
import { describe, it, expect } from 'vitest'
import express, { type Request, type Response as ExpressResponse, type NextFunction } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  buildPerTokenRpmLimiter,
  readPipelineApiRpm,
  DEFAULT_PIPELINE_API_RPM,
} from '../perTokenRpm.js'

async function withApp(
  apiKeyId: string | undefined,
  limit: number,
  nowFn?: () => number,
): Promise<{ fetch: (path?: string) => Promise<Response>; close: () => Promise<void> }> {
  const limiter = buildPerTokenRpmLimiter(limit, nowFn)
  const app = express()
  app.use((req: Request, _res: ExpressResponse, next: NextFunction) => {
    if (apiKeyId) (req as unknown as { _apiKeyId: string })._apiKeyId = apiKeyId
    next()
  })
  app.get('/x', limiter, (_req, res) => {
    res.json({ ok: true })
  })
  const server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  return {
    fetch: (path = '/x') => fetch(`http://127.0.0.1:${port}${path}`),
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

describe('perTokenRpmLimiter', () => {
  it('passes requests under the limit', async () => {
    let now = 1_000_000_000_000
    const fixed = () => now
    const harness = await withApp('tok-1', 3, fixed)
    try {
      for (let i = 0; i < 3; i++) {
        const res = await harness.fetch()
        expect(res.status).toBe(200)
      }
    } finally {
      await harness.close()
    }
  })

  it('returns 429 with Retry-After once the limit is exceeded', async () => {
    let now = 1_000_000_000_000
    const fixed = () => now
    const harness = await withApp('tok-2', 2, fixed)
    try {
      const r1 = await harness.fetch(); expect(r1.status).toBe(200)
      const r2 = await harness.fetch(); expect(r2.status).toBe(200)
      const r3 = await harness.fetch()
      expect(r3.status).toBe(429)
      const retry = r3.headers.get('Retry-After')
      expect(retry).toBeTruthy()
      expect(Number(retry)).toBeGreaterThanOrEqual(1)
    } finally {
      await harness.close()
    }
  })

  it('resets at the next minute boundary', async () => {
    let now = 1_000_000_000_000
    const fixed = () => now
    const harness = await withApp('tok-3', 1, fixed)
    try {
      const r1 = await harness.fetch(); expect(r1.status).toBe(200)
      const r2 = await harness.fetch(); expect(r2.status).toBe(429)
      // Advance the clock past the window boundary.
      now += 60_001
      const r3 = await harness.fetch(); expect(r3.status).toBe(200)
    } finally {
      await harness.close()
    }
  })

  it('buckets independently per token (same limiter instance, two tokens)', async () => {
    // Build ONE limiter and exercise two different token ids against
    // it. Per Copilot review: two separate Express apps each with
    // their own limiter wouldn't actually exercise the per-token
    // partitioning — the test would pass even if the limiter used a
    // global bucket. By stamping the apiKeyId per-request via a query
    // string parameter on a SHARED app + limiter, one token hitting
    // the limit should NOT block the other.
    const now = 1_000_000_000_000
    const fixed = () => now
    const limiter = buildPerTokenRpmLimiter(1, fixed)
    const app = express()
    app.use((req: Request, _res: ExpressResponse, next: NextFunction) => {
      // Pull tokenId from a query param so each request can differ.
      const tok = (req.query.tok as string | undefined) ?? undefined
      if (tok) (req as unknown as { _apiKeyId: string })._apiKeyId = tok
      next()
    })
    app.get('/x', limiter, (_req, res) => { res.json({ ok: true }) })
    const server = createServer(app)
    await new Promise<void>(resolve => server.listen(0, resolve))
    const port = (server.address() as AddressInfo).port
    const base = `http://127.0.0.1:${port}/x`
    try {
      // tok-A: first hits 200, second hits 429 (limit 1).
      const a1 = await fetch(`${base}?tok=tok-A`); expect(a1.status).toBe(200)
      const a2 = await fetch(`${base}?tok=tok-A`); expect(a2.status).toBe(429)
      // tok-B should be unaffected by tok-A burning its bucket.
      const b1 = await fetch(`${base}?tok=tok-B`); expect(b1.status).toBe(200)
      const b2 = await fetch(`${base}?tok=tok-B`); expect(b2.status).toBe(429)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('passes anonymous requests (no _apiKeyId)', async () => {
    const harness = await withApp(undefined, 1)
    try {
      // Without a token id, the limiter is permissive.
      for (let i = 0; i < 5; i++) {
        const res = await harness.fetch()
        expect(res.status).toBe(200)
      }
    } finally {
      await harness.close()
    }
  })

  it('limit <= 0 disables the limiter (no-op middleware)', async () => {
    const harness = await withApp('tok-Z', 0)
    try {
      for (let i = 0; i < 10; i++) {
        const res = await harness.fetch()
        expect(res.status).toBe(200)
      }
    } finally {
      await harness.close()
    }
  })
})

describe('readPipelineApiRpm', () => {
  it('returns the default when env var is missing', () => {
    expect(readPipelineApiRpm({})).toBe(DEFAULT_PIPELINE_API_RPM)
  })
  it('parses a positive integer', () => {
    expect(readPipelineApiRpm({ MAX_PIPELINE_API_RPM: '60' })).toBe(60)
  })
  it('accepts 0 (disabled)', () => {
    expect(readPipelineApiRpm({ MAX_PIPELINE_API_RPM: '0' })).toBe(0)
  })
  it('falls back to default on NaN', () => {
    expect(readPipelineApiRpm({ MAX_PIPELINE_API_RPM: 'abc' })).toBe(DEFAULT_PIPELINE_API_RPM)
  })
  it('falls back to default on negative', () => {
    expect(readPipelineApiRpm({ MAX_PIPELINE_API_RPM: '-5' })).toBe(DEFAULT_PIPELINE_API_RPM)
  })
})
