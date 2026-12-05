/**
 * Audit-wiring tests. Verifies that the integration
 * points (middleware, hook callbacks, route handlers) actually call
 * `auditRepo.record` with the expected action/actor/target. The
 * `auditedAction` helper itself is unit-tested separately in
 * `auditedAction.test.ts` — these tests cover that the WIRING fires.
 *
 * Each block focuses on one surface and stays loud about what's
 * being asserted: a future refactor that drops the audit call from
 * any of these surfaces should fail one of these tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'

// `vi.mock` factories are hoisted before top-level `const`/`let`
// initializations. Closing over a plain top-level variable is a
// known footgun (the variable is `undefined` when the factory
// runs). `vi.hoisted` lifts the mock alongside the mock factory so
// both are available together — same pattern auditedAction.test.ts
// already uses for its `state` object.
const state = vi.hoisted(() => ({
  recordMock: ((..._args: unknown[]) => Promise.resolve({})) as unknown as ReturnType<typeof vi.fn>,
}))
state.recordMock = vi.fn().mockResolvedValue({})

vi.mock('@server/infrastructure/audit/index.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/infrastructure/audit/index.js')
  >('@server/infrastructure/audit/index.js')
  return {
    ...actual,
    auditRepo: { record: state.recordMock, query: vi.fn() },
  }
})

// `requireSuperadmin` reads the grant repo on every
// request. Mock it so per-test we can flip whether the test user
// holds a grant. Default: grant present (the historical assumption
// of these tests was "isSuperadmin: true session flag = admit").
const grantState = vi.hoisted(() => ({
  granted: true,
}))
vi.mock('@server/domain/superadminGrants/index.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/domain/superadminGrants/index.js')
  >('@server/domain/superadminGrants/index.js')
  return {
    ...actual,
    isSuperadminUser: vi.fn(async () => grantState.granted),
  }
})

const recordMock = state.recordMock

const { requireSuperadmin, requireSuperadminWithoutAccessLog } = await import(
  '@server/infrastructure/auth/middleware.js'
)
const { AUDIT_ACTIONS, AUDIT_TARGET_TYPES } = await import(
  '@server/infrastructure/audit/index.js'
)

interface FakeRes {
  statusCode: number
  body: unknown
  status: (n: number) => FakeRes
  json: (b: unknown) => FakeRes
}

function makeRes(): FakeRes {
  const r: FakeRes = {
    statusCode: 200,
    body: undefined,
    status(n) {
      this.statusCode = n
      return this
    },
    json(b) {
      this.body = b
      return this
    },
  }
  return r
}

function makeSuperReq(opts: {
  hasSession?: boolean
  isSuperadmin?: boolean
  superadminHeader?: string
  path?: string
  method?: string
}): Request {
  const headers: Record<string, string> = {}
  if (opts.superadminHeader !== undefined) {
    headers['x-superadmin-mode'] = opts.superadminHeader
  }
  return {
    headers,
    method: opts.method ?? 'GET',
    path: opts.path ?? '/api/admin/test',
    _sessionResolved: true,
    _sessionUser:
      opts.hasSession === false
        ? null
        : {
            id: 'super-user',
            email: 'sa@x.io',
            isSuperadmin: opts.isSuperadmin === true,
          },
  } as unknown as Request
}

beforeEach(() => {
  recordMock.mockReset()
  recordMock.mockResolvedValue({})
  grantState.granted = true
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('requireSuperadmin — audit-record wiring', () => {
  it('records superadmin.access on an allowed escalated request', async () => {
    const req = makeSuperReq({
      isSuperadmin: true,
      superadminHeader: 'on',
      path: '/api/admin/settings',
      method: 'POST',
    })
    const res = makeRes()
    let nextCalled = false
    await requireSuperadmin(req, res as unknown as Response, () => {
      nextCalled = true
    })
    expect(nextCalled).toBe(true)
    // Allow a microtask for the void-async record() to dispatch.
    await Promise.resolve()
    expect(recordMock).toHaveBeenCalledTimes(1)
    expect(recordMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AUDIT_ACTIONS.superadmin.access,
        actorUserId: 'super-user',
        targetType: AUDIT_TARGET_TYPES.route,
        targetId: '/api/admin/settings',
        result: 'success',
        meta: expect.objectContaining({ method: 'POST', via: 'requireSuperadmin' }),
      }),
    )
  })

  it('does NOT record on a 403 (header missing — escalation rejected)', async () => {
    const req = makeSuperReq({ isSuperadmin: true })
    const res = makeRes()
    await requireSuperadmin(req, res as unknown as Response, () => {})
    await Promise.resolve()
    expect(res.statusCode).toBe(403)
    expect(recordMock).not.toHaveBeenCalled()
  })

  it('does NOT record on a 403 (user has no grant)', async () => {
    // The grant collection is the authority; the
    // session flag is no longer consulted. Flip the grant absent
    // to exercise the no-grant rejection path.
    grantState.granted = false
    const req = makeSuperReq({ isSuperadmin: false, superadminHeader: 'on' })
    const res = makeRes()
    await requireSuperadmin(req, res as unknown as Response, () => {})
    await Promise.resolve()
    expect(res.statusCode).toBe(403)
    expect(recordMock).not.toHaveBeenCalled()
  })

  it('does NOT record on a 401 (no session)', async () => {
    const req = makeSuperReq({ hasSession: false, superadminHeader: 'on' })
    const res = makeRes()
    await requireSuperadmin(req, res as unknown as Response, () => {})
    await Promise.resolve()
    expect(res.statusCode).toBe(401)
    expect(recordMock).not.toHaveBeenCalled()
  })

  it('swallows audit-record failure (must not block the request)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    recordMock.mockRejectedValueOnce(new Error('mongo down'))
    const req = makeSuperReq({ isSuperadmin: true, superadminHeader: 'on' })
    const res = makeRes()
    let nextCalled = false
    await requireSuperadmin(req, res as unknown as Response, () => {
      nextCalled = true
    })
    // next() fires immediately because the audit write is fire-and-forget.
    expect(nextCalled).toBe(true)
    // Wait for the rejected promise to fire its .catch handler.
    await Promise.resolve()
    await Promise.resolve()
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/\[audit\] failed to record superadmin\.access/),
    )
  })
})

describe('requireSuperadminWithoutAccessLog — no-recursion contract for audit-read routes', () => {
  // Sibling middleware variant used ONLY by `GET /api/admin/audit`.
  // Same gate semantics (session + flag + header), but it MUST NOT
  // call `auditRepo.record` — every audit-log page load would
  // otherwise create new `superadmin.access` rows in the same
  // collection the page is reading from, bloating the actor's own
  // audit footprint and forcing the page to render its own reads.
  // Stubbed middleware once pinned this; these tests exercise the
  // REAL middleware to prove the contract.
  it('allows when isSuperadmin=true AND header=on, and does NOT write an audit row', async () => {
    const req = makeSuperReq({
      isSuperadmin: true,
      superadminHeader: 'on',
      path: '/api/admin/audit',
      method: 'GET',
    })
    const res = makeRes()
    let nextCalled = false
    await requireSuperadminWithoutAccessLog(req, res as unknown as Response, () => {
      nextCalled = true
    })
    expect(nextCalled).toBe(true)
    await Promise.resolve()
    expect(recordMock).not.toHaveBeenCalled()
  })

  it('still 403s a non-superadmin (gate semantics unchanged) and does NOT write an audit row', async () => {
    grantState.granted = false
    const req = makeSuperReq({ isSuperadmin: false, superadminHeader: 'on' })
    const res = makeRes()
    await requireSuperadminWithoutAccessLog(req, res as unknown as Response, () => {})
    await Promise.resolve()
    expect(res.statusCode).toBe(403)
    expect(recordMock).not.toHaveBeenCalled()
  })

  it('still 403s when the escalation header is missing, and does NOT write an audit row', async () => {
    const req = makeSuperReq({ isSuperadmin: true })
    const res = makeRes()
    await requireSuperadminWithoutAccessLog(req, res as unknown as Response, () => {})
    await Promise.resolve()
    expect(res.statusCode).toBe(403)
    expect(recordMock).not.toHaveBeenCalled()
  })

  it('still 401s when no session, and does NOT write an audit row', async () => {
    const req = makeSuperReq({ hasSession: false, superadminHeader: 'on' })
    const res = makeRes()
    await requireSuperadminWithoutAccessLog(req, res as unknown as Response, () => {})
    await Promise.resolve()
    expect(res.statusCode).toBe(401)
    expect(recordMock).not.toHaveBeenCalled()
  })
})
