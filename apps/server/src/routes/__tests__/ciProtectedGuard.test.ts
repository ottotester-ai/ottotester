/**
 * ciProtectedGuard — defense-in-depth gate for DELETE on CI/CD entry-
 * point entities. Pure function; tested without Express fixtures.
 *
 * Contract: when entity.ciProtected is true, BOTH `?force=true` AND
 * `X-OttoTester-Confirm-Delete: <entity-name>` are required; missing
 * either is a 409. Either gate alone is rejected — the dual-gate design
 * is the load-bearing property tested here.
 */
import { describe, it, expect, vi } from 'vitest'
import type { Request, Response } from 'express'
import { assertCanDeleteCiProtected } from '@server/routes/ciProtectedGuard.js'

function makeRes(): Response & { statusCode: number; body?: unknown } {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this },
    json(body: unknown) { this.body = body; return this },
  }
  return res as unknown as Response & { statusCode: number; body?: unknown }
}

function makeReq(opts: { force?: string; header?: string } = {}): Request {
  return {
    query: opts.force !== undefined ? { force: opts.force } : {},
    header: vi.fn((name: string) =>
      name.toLowerCase() === 'x-ottotester-confirm-delete' ? opts.header : undefined,
    ),
  } as unknown as Request
}

describe('assertCanDeleteCiProtected', () => {
  it('returns true (allow) when entity is not ciProtected, ignoring gates', () => {
    const res = makeRes()
    const ok = assertCanDeleteCiProtected(
      makeReq(),
      res,
      { name: 'smoke', ciProtected: false },
    )
    expect(ok).toBe(true)
    expect(res.statusCode).toBe(200) // unchanged
    expect(res.body).toBeUndefined()
  })

  it('returns true when ciProtected and BOTH gates satisfied with matching name', () => {
    const res = makeRes()
    const ok = assertCanDeleteCiProtected(
      makeReq({ force: 'true', header: 'smoke-suite' }),
      res,
      { name: 'smoke-suite', ciProtected: true },
    )
    expect(ok).toBe(true)
    expect(res.body).toBeUndefined()
  })

  it('rejects with 409 when ciProtected and no force/no header', () => {
    const res = makeRes()
    const ok = assertCanDeleteCiProtected(
      makeReq(),
      res,
      { name: 'smoke', ciProtected: true },
    )
    expect(ok).toBe(false)
    expect(res.statusCode).toBe(409)
    expect(res.body).toMatchObject({
      error: 'ci_protected',
      ciProtected: true,
      entityName: 'smoke',
    })
  })

  it('rejects with 409 when force=true but header is missing', () => {
    const res = makeRes()
    const ok = assertCanDeleteCiProtected(
      makeReq({ force: 'true' }),
      res,
      { name: 'smoke', ciProtected: true },
    )
    expect(ok).toBe(false)
    expect(res.statusCode).toBe(409)
  })

  it('rejects with 409 when header is correct but force is missing', () => {
    const res = makeRes()
    const ok = assertCanDeleteCiProtected(
      makeReq({ header: 'smoke' }),
      res,
      { name: 'smoke', ciProtected: true },
    )
    expect(ok).toBe(false)
    expect(res.statusCode).toBe(409)
  })

  it('rejects with 409 when header is supplied but does not match the entity name', () => {
    const res = makeRes()
    const ok = assertCanDeleteCiProtected(
      makeReq({ force: 'true', header: 'wrong-name' }),
      res,
      { name: 'smoke', ciProtected: true },
    )
    expect(ok).toBe(false)
    expect(res.statusCode).toBe(409)
  })

  it('rejects with 409 when force is "false" (only literal "true" passes)', () => {
    const res = makeRes()
    const ok = assertCanDeleteCiProtected(
      makeReq({ force: 'false', header: 'smoke' }),
      res,
      { name: 'smoke', ciProtected: true },
    )
    expect(ok).toBe(false)
    expect(res.statusCode).toBe(409)
  })
})
