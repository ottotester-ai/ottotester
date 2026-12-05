/**
 * Unit tests for `requireRunToken` — the bearer-token middleware
 * gating `/api/runtime/*` routes.
 *
 * Covers:
 *   - 401 when the Authorization header is missing or malformed
 *   - 401 when the runId param is missing
 *   - 401 when the run doesn't exist
 *   - 401 when the token doesn't match
 *   - 200-path (calls next()) when the runId + token are valid
 *   - timing-safe compare doesn't crash on mismatched buffer lengths
 *     (the hex-length precheck takes the bad-length case out before
 *     `timingSafeEqual` runs)
 *   - the `req.workspaceId` is populated on success so downstream
 *     handlers can scope by tenant
 *
 * Built on the same fake req/res scaffolding the `superadmin.test.ts`
 * suite uses. No Express server, no Mongo — `findRunForSubprocessAuth`
 * is mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response, NextFunction } from 'express'

const mockFind = vi.fn()
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunForSubprocessAuth: mockFind,
}))

const { requireRunToken } = await import('@server/infrastructure/auth/requireRunToken.js')

interface FakeRes {
  statusCode: number
  body: unknown
  status: (n: number) => FakeRes
  json: (b: unknown) => FakeRes
}
function makeRes(): FakeRes {
  const res: FakeRes = {
    statusCode: 0,
    body: undefined,
    status(n: number) { this.statusCode = n; return this },
    json(b: unknown) { this.body = b; return this },
  }
  return res
}

function makeReq(opts: {
  runId?: string | undefined
  authorization?: string | undefined
  /** Pass `'missing'` to drop the runId param entirely (simulates a
   * mount where the URL pattern didn't capture `:runId`), or
   * `'non-string'` to inject a non-string value (defensive coverage
   * for the type-narrow in the middleware). Default is `'present'`,
   * which uses `opts.runId` or empty string. */
  runIdKind?: 'present' | 'missing' | 'non-string'
}): Request {
  // Minimum surface to drive the middleware. Mirrors the Express
  // request shape closely enough — only the parts the middleware
  // reads are populated.
  const params: Record<string, unknown> = {}
  if (opts.runIdKind === 'missing') {
    // params object exists but has no `runId` key.
  } else if (opts.runIdKind === 'non-string') {
    params.runId = ['some-array']
  } else {
    params.runId = opts.runId ?? ''
  }
  return {
    params,
    header(name: string): string | undefined {
      if (name.toLowerCase() === 'authorization') return opts.authorization
      return undefined
    },
  } as unknown as Request
}

const VALID_HEX = 'a'.repeat(64)
const OTHER_HEX = 'b'.repeat(64)

describe('requireRunToken', () => {
  beforeEach(() => {
    mockFind.mockReset()
  })
  afterEach(() => {
    mockFind.mockReset()
  })

  it('401s when Authorization header is missing', async () => {
    const req = makeReq({ runId: 'run-1' })
    const res = makeRes()
    const next = vi.fn() as unknown as NextFunction
    await requireRunToken(req, res as unknown as Response, next)
    expect(res.statusCode).toBe(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('401s when the runId path param is missing entirely', async () => {
    // Defensive coverage: if a future caller mounts the middleware on
    // a path that doesn't capture `:runId`, the gate must still reject
    // — never accept a request without proving identity.
    const req = makeReq({ runIdKind: 'missing', authorization: 'Bearer ' + VALID_HEX })
    const res = makeRes()
    const next = vi.fn() as unknown as NextFunction
    await requireRunToken(req, res as unknown as Response, next)
    expect(res.statusCode).toBe(401)
    expect(next).not.toHaveBeenCalled()
    expect(mockFind).not.toHaveBeenCalled()
  })

  it('401s when the runId param is a non-string value', async () => {
    // The middleware type-narrows `req.params.runId` to a string;
    // a non-string value (e.g. `string[]` from a future Express
    // quirk) is treated as missing identity.
    const req = makeReq({ runIdKind: 'non-string', authorization: 'Bearer ' + VALID_HEX })
    const res = makeRes()
    const next = vi.fn() as unknown as NextFunction
    await requireRunToken(req, res as unknown as Response, next)
    expect(res.statusCode).toBe(401)
    expect(next).not.toHaveBeenCalled()
    expect(mockFind).not.toHaveBeenCalled()
  })

  it('401s when Authorization header has wrong scheme', async () => {
    const req = makeReq({ runId: 'run-1', authorization: 'Basic ' + VALID_HEX })
    const res = makeRes()
    const next = vi.fn() as unknown as NextFunction
    await requireRunToken(req, res as unknown as Response, next)
    expect(res.statusCode).toBe(401)
  })

  it('401s when bearer hex is wrong length', async () => {
    const req = makeReq({ runId: 'run-1', authorization: 'Bearer abc123' })
    const res = makeRes()
    const next = vi.fn() as unknown as NextFunction
    await requireRunToken(req, res as unknown as Response, next)
    expect(res.statusCode).toBe(401)
    // Short-circuited before the DB hit — no findRun call.
    expect(mockFind).not.toHaveBeenCalled()
  })

  it('401s when bearer contains non-hex characters', async () => {
    const req = makeReq({ runId: 'run-1', authorization: 'Bearer ' + 'g'.repeat(64) })
    const res = makeRes()
    const next = vi.fn() as unknown as NextFunction
    await requireRunToken(req, res as unknown as Response, next)
    expect(res.statusCode).toBe(401)
    expect(mockFind).not.toHaveBeenCalled()
  })

  it('401s when the run does not exist', async () => {
    mockFind.mockResolvedValueOnce(null)
    const req = makeReq({ runId: 'run-missing', authorization: 'Bearer ' + VALID_HEX })
    const res = makeRes()
    const next = vi.fn() as unknown as NextFunction
    await requireRunToken(req, res as unknown as Response, next)
    expect(res.statusCode).toBe(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('401s when the token does not match', async () => {
    mockFind.mockResolvedValueOnce({ workspaceId: 'ws-1', subprocessToken: VALID_HEX })
    const req = makeReq({ runId: 'run-1', authorization: 'Bearer ' + OTHER_HEX })
    const res = makeRes()
    const next = vi.fn() as unknown as NextFunction
    await requireRunToken(req, res as unknown as Response, next)
    expect(res.statusCode).toBe(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('calls next() and populates runId + workspaceId + variantId when token + runId match', async () => {
    mockFind.mockResolvedValueOnce({ workspaceId: 'ws-1', variantId: 'var-1', subprocessToken: VALID_HEX })
    const req = makeReq({ runId: 'run-1', authorization: 'Bearer ' + VALID_HEX })
    const res = makeRes()
    const next = vi.fn() as unknown as NextFunction
    await requireRunToken(req, res as unknown as Response, next)
    expect(next).toHaveBeenCalled()
    expect(res.statusCode).toBe(0) // unchanged — handler did not set a status
    const reqExt = req as Request & { runId?: string; workspaceId?: string; variantId?: string }
    expect(reqExt.runId).toBe('run-1')
    expect(reqExt.workspaceId).toBe('ws-1')
    expect(reqExt.variantId).toBe('var-1')
  })

  it('sets no variantId on a run the lookup gives none for', async () => {
    mockFind.mockResolvedValueOnce({ workspaceId: 'ws-1', subprocessToken: VALID_HEX })
    const req = makeReq({ runId: 'run-1', authorization: 'Bearer ' + VALID_HEX })
    const next = vi.fn() as unknown as NextFunction
    await requireRunToken(req, makeRes() as unknown as Response, next)
    expect(next).toHaveBeenCalled()
    expect((req as Request & { variantId?: string }).variantId).toBeUndefined()
  })

  it('is case-insensitive on the bearer hex (uppercase header still matches)', async () => {
    mockFind.mockResolvedValueOnce({ workspaceId: 'ws-1', subprocessToken: VALID_HEX })
    const req = makeReq({ runId: 'run-1', authorization: 'Bearer ' + VALID_HEX.toUpperCase() })
    const res = makeRes()
    const next = vi.fn() as unknown as NextFunction
    await requireRunToken(req, res as unknown as Response, next)
    expect(next).toHaveBeenCalled()
  })
})
