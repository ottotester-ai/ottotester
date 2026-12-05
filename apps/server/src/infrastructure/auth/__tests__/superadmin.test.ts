/**
 * Unit tests for the superadmin backend.
 *
 * Covers:
 *   - `requireSuperadmin`: allows when flag + header both set; 403 when
 *     either is missing; 401 when no session; populates `req.user`
 *   - `isSuperadminEscalation`: predicate semantics (flag-only false,
 *     header-only false, both true, wrong-value false)
 *   - `requirePermission` / `requireOrgPermission` deliberately do NOT
 *     bypass for a superadmin — workspace-scoped routes mount
 *     `requireWorkspaceMember` upstream which rejects non-members
 *     first; the documented design scopes superadmin
 *     bypass to `requireSuperadmin` on admin-tier routes only
 *   - `runSuperadminGrantSeed` first-boot semantics
 *   - `parseInitialSuperadminsEnv` normalization
 *
 * The middleware tests construct minimal req/res stand-ins — no Express
 * server, no Better Auth, no Mongo. The bootstrap tests mock
 * `mongoose.connection.db.collection('users')` the same way the
 * migration tests (e.g. `backfillRunType.test.ts`) already do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'

// Mock the audit repo BEFORE importing middleware so the
// `logSuperadminAccess` call (which now writes to auditRepo) doesn't
// try to touch Mongo. We don't assert on the
// record here — the dedicated audit-wiring suite covers that — but
// the mock keeps the test side-effect-free.
vi.mock('@server/infrastructure/audit/index.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/infrastructure/audit/index.js')
  >('@server/infrastructure/audit/index.js')
  return {
    ...actual,
    auditRepo: { record: vi.fn().mockResolvedValue({}), query: vi.fn() },
  }
})

// `requireSuperadmin` now consults the grant repo on
// every request, and `runSuperadminGrantSeed` writes to it. Mock the
// repo at module scope so we can flip per-test state for both reads
// and writes.
const grantedUserIds = new Set<string>()
interface FakeGrantRow {
  _id: string
  userId: string
  grantedBy: string
  grantedAt: Date
}
const grantRows = new Map<string, FakeGrantRow>()
vi.mock('@server/domain/superadminGrants/index.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/domain/superadminGrants/index.js')
  >('@server/domain/superadminGrants/index.js')
  return {
    ...actual,
    isSuperadminUser: vi.fn(async (userId: string) => grantedUserIds.has(userId)),
    countAllGrants: vi.fn(async () => grantRows.size),
    createGrant: vi.fn(async (input: { userId: string; grantedBy: string; grantedAt?: Date }) => {
      const row: FakeGrantRow = {
        _id: `grant-${input.userId}`,
        userId: input.userId,
        grantedBy: input.grantedBy,
        grantedAt: input.grantedAt ?? new Date(),
      }
      grantRows.set(input.userId, row)
      return row
    }),
  }
})

const {
  isSuperadminEscalation,
  requirePermission,
  requireOrgPermission,
  requireSuperadmin,
} = await import('@server/infrastructure/auth/middleware.js')
const {
  parseInitialSuperadminsEnv,
  runSuperadminGrantSeed,
} = await import('@server/infrastructure/auth/superadminBootstrap.js')

// ─── Middleware test helpers ────────────────────────────────────────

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
    status(n) { this.statusCode = n; return this },
    json(b) { this.body = b; return this },
  }
  return r
}

/** Build a minimal Request with `user` + `headers` + optional `role`
 * populated. The type cast is unavoidable — Express' Request is a huge
 * surface and the middleware only touches the few fields we set here. */
function makeReq(opts: {
  isSuperadmin?: boolean
  superadminHeader?: string
  role?: 'owner' | 'admin' | 'billing' | 'member'
  params?: Record<string, string>
}): Request {
  const headers: Record<string, string> = {}
  if (opts.superadminHeader !== undefined) {
    headers['x-superadmin-mode'] = opts.superadminHeader
  }
  return {
    user: {
      id: 'user-test',
      email: 'test@example.test',
      isSuperadmin: opts.isSuperadmin === true,
    },
    headers,
    params: opts.params ?? {},
    role: opts.role,
  } as unknown as Request
}

// ─── isSuperadminEscalation predicate ───────────────────────────────

describe('isSuperadminEscalation', () => {
  it('true iff flag AND header both set to expected values', () => {
    expect(isSuperadminEscalation(makeReq({ isSuperadmin: true, superadminHeader: 'on' }))).toBe(true)
  })
  it('false when flag is missing (header alone is insufficient)', () => {
    expect(isSuperadminEscalation(makeReq({ isSuperadmin: false, superadminHeader: 'on' }))).toBe(false)
  })
  it('false when header is missing (flag alone is insufficient)', () => {
    expect(isSuperadminEscalation(makeReq({ isSuperadmin: true }))).toBe(false)
  })
  it('false when header has wrong value (only literal "on" qualifies)', () => {
    expect(isSuperadminEscalation(makeReq({ isSuperadmin: true, superadminHeader: 'true' }))).toBe(false)
    expect(isSuperadminEscalation(makeReq({ isSuperadmin: true, superadminHeader: '1' }))).toBe(false)
    expect(isSuperadminEscalation(makeReq({ isSuperadmin: true, superadminHeader: 'ON' }))).toBe(false)
  })
})

// ─── requirePermission: superadmin bypass deliberately ABSENT ───────
//
// The bypass was originally placed inside `requirePermission`, but
// a review found that workspace-scoped routes mount
// `requireWorkspaceMember` upstream which rejects non-org-members
// before this middleware runs. A bypass here would be unreachable
// for the cross-org access pattern it was meant to enable. Admin-tier
// access goes through `requireSuperadmin` on `/admin/*` routes
// (which do NOT mount `requireWorkspaceMember`). These tests pin
// the documented scope decision: even an escalated superadmin gets
// the normal matrix check from this middleware.

describe('requirePermission — superadmin bypass deliberately absent', () => {
  it('rejects an escalated superadmin with a non-permitted role (no bypass here)', () => {
    // Org-tier action: members.invite is admin/owner only. A
    // 'member' role hits the deny path same way 'reviewer'
    // used to under the legacy single-tier model. Keeps the test
    // grounded in a real Action key from the current matrix.
    const mw = requirePermission('members.invite')
    const req = makeReq({ isSuperadmin: true, superadminHeader: 'on', role: 'member' })
    const res = makeRes()
    let nextCalled = false
    mw(req, res as unknown as Response, () => { nextCalled = true })
    expect(nextCalled).toBe(false)
    expect(res.statusCode).toBe(403)
    expect(res.body).toMatchObject({ action: 'members.invite' })
  })

  it('normal allow path still works for a non-superadmin with a permitted role', () => {
    const mw = requirePermission('members.invite')
    const req = makeReq({ isSuperadmin: false, role: 'admin' })
    const res = makeRes()
    let nextCalled = false
    mw(req, res as unknown as Response, () => { nextCalled = true })
    expect(nextCalled).toBe(true)
    expect(res.body).toBeUndefined()
  })
})

// ─── requireSuperadmin: the admin-tier gate ─────────────────────────

/** Helper for `requireSuperadmin` tests — it calls into `resolveSession`,
 * so we pre-populate the per-request session cache (`_sessionResolved`
 * + `_sessionUser`) to avoid touching Better Auth or Mongo. */
function makeSuperReq(opts: {
  hasSession?: boolean
  isSuperadmin?: boolean
  superadminHeader?: string
}): Request {
  const headers: Record<string, string> = {}
  if (opts.superadminHeader !== undefined) {
    headers['x-superadmin-mode'] = opts.superadminHeader
  }
  return {
    headers,
    method: 'GET',
    path: '/api/admin/test',
    _sessionResolved: true,
    _sessionUser: opts.hasSession === false
      ? null
      : {
          id: 'user-test',
          email: 'test@example.test',
          isSuperadmin: opts.isSuperadmin === true,
        },
  } as unknown as Request
}

describe('requireSuperadmin', () => {
  beforeEach(() => {
    grantedUserIds.clear()
  })

  it('allows when user has a grant AND x-superadmin-mode=on', async () => {
    grantedUserIds.add('user-test')
    const req = makeSuperReq({ isSuperadmin: true, superadminHeader: 'on' })
    const res = makeRes()
    let nextCalled = false
    await requireSuperadmin(req, res as unknown as Response, () => { nextCalled = true })
    expect(nextCalled).toBe(true)
    expect(res.statusCode).toBe(200) // unchanged
    // Populates req.user so downstream handlers see the actor.
    expect(req.user?.id).toBe('user-test')
  })

  it('403s when grant exists but escalation header missing', async () => {
    grantedUserIds.add('user-test')
    const req = makeSuperReq({ isSuperadmin: true })
    const res = makeRes()
    let nextCalled = false
    await requireSuperadmin(req, res as unknown as Response, () => { nextCalled = true })
    expect(nextCalled).toBe(false)
    expect(res.statusCode).toBe(403)
    // Message names the header so a legitimate superadmin can fix the request.
    expect(JSON.stringify(res.body)).toContain('x-superadmin-mode')
  })

  it('403s when header set but user has no grant (grant collection is the authority)', async () => {
    // grantedUserIds intentionally NOT populated — even with the
    // session-flag `isSuperadmin: true` set, a missing grant is the
    // rejection path.
    const req = makeSuperReq({ isSuperadmin: true, superadminHeader: 'on' })
    const res = makeRes()
    let nextCalled = false
    await requireSuperadmin(req, res as unknown as Response, () => { nextCalled = true })
    expect(nextCalled).toBe(false)
    expect(res.statusCode).toBe(403)
    // Generic "superadmin access required" — does NOT name the header
    // (the user has no grant, so the header is irrelevant info).
    expect(JSON.stringify(res.body)).not.toContain('x-superadmin-mode')
  })

  it('revocation propagates on the next request (no in-memory cache)', async () => {
    // Granted: first request passes.
    grantedUserIds.add('user-test')
    {
      const req = makeSuperReq({ isSuperadmin: true, superadminHeader: 'on' })
      const res = makeRes()
      let nextCalled = false
      await requireSuperadmin(req, res as unknown as Response, () => { nextCalled = true })
      expect(nextCalled).toBe(true)
    }
    // Revoke: next request is rejected. This pins the load-bearing
    // "revoke takes effect on the next request" guarantee — no
    // module-level cache means the second request sees
    // the absence.
    grantedUserIds.delete('user-test')
    {
      const req = makeSuperReq({ isSuperadmin: true, superadminHeader: 'on' })
      const res = makeRes()
      let nextCalled = false
      await requireSuperadmin(req, res as unknown as Response, () => { nextCalled = true })
      expect(nextCalled).toBe(false)
      expect(res.statusCode).toBe(403)
    }
  })

  it('403s when header has wrong value (only literal "on" qualifies)', async () => {
    grantedUserIds.add('user-test')
    const req = makeSuperReq({ isSuperadmin: true, superadminHeader: 'true' })
    const res = makeRes()
    let nextCalled = false
    await requireSuperadmin(req, res as unknown as Response, () => { nextCalled = true })
    expect(nextCalled).toBe(false)
    expect(res.statusCode).toBe(403)
  })

  it('401s when no session', async () => {
    const req = makeSuperReq({ hasSession: false, superadminHeader: 'on' })
    const res = makeRes()
    let nextCalled = false
    await requireSuperadmin(req, res as unknown as Response, () => { nextCalled = true })
    expect(nextCalled).toBe(false)
    expect(res.statusCode).toBe(401)
  })
})

// ─── requireOrgPermission short-circuit ─────────────────────────────
//
// `requireOrgPermission` calls into `resolveSession` + `getOrgById` +
// `getMemberRoleInActiveOrg`. We mock the latter two so the short-
// circuit can be tested without a Mongo connection. `resolveSession`
// is replaced by populating `req._sessionResolved` + `req._sessionUser`
// (its per-request cache), which the function honors instead of
// calling Better Auth.

vi.mock('@server/domain/orgs/orgRepository.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/orgs/orgRepository.js')>(
    '@server/domain/orgs/orgRepository.js',
  )
  return {
    ...actual,
    getOrgById: vi.fn(),
    getMemberRoleInActiveOrg: vi.fn(),
  }
})

const orgRepoModule = await import('@server/domain/orgs/orgRepository.js')

function makeOrgReq(opts: {
  isSuperadmin?: boolean
  superadminHeader?: string
  orgId?: string
}): Request {
  const headers: Record<string, string> = {}
  if (opts.superadminHeader !== undefined) {
    headers['x-superadmin-mode'] = opts.superadminHeader
  }
  return {
    headers,
    params: { orgId: opts.orgId ?? 'org-123' },
    // Pre-populate the session cache so `resolveSession` returns the
    // fake user without hitting Better Auth.
    _sessionResolved: true,
    _sessionUser: {
      id: 'user-test',
      email: 'test@example.test',
      isSuperadmin: opts.isSuperadmin === true,
    },
  } as unknown as Request
}

describe('requireOrgPermission — superadmin bypass deliberately absent', () => {
  // Same scoping decision as `requirePermission`: a bypass here would
  // let an escalated non-member past this middleware only to fail
  // inside the route handler (which re-enters Better Auth org-plugin
  // APIs that check membership against the caller's real identity).
  // Cross-org org-data access uses Better Auth impersonation instead.

  beforeEach(() => {
    vi.mocked(orgRepoModule.getOrgById).mockReset()
    vi.mocked(orgRepoModule.getMemberRoleInActiveOrg).mockReset()
  })

  it('rejects an escalated superadmin who is not a member of the target org', async () => {
    vi.mocked(orgRepoModule.getOrgById).mockResolvedValue({ _id: 'org-123', name: 'Acme' } as never)
    vi.mocked(orgRepoModule.getMemberRoleInActiveOrg).mockResolvedValue(null)

    const mw = requireOrgPermission('org.delete') // owner-only
    const req = makeOrgReq({ isSuperadmin: true, superadminHeader: 'on' })
    const res = makeRes()
    let nextCalled = false
    await mw(req, res as unknown as Response, () => { nextCalled = true })
    expect(nextCalled).toBe(false)
    expect(res.statusCode).toBe(403)
    expect(JSON.stringify(res.body)).toContain('Not a member of this org')
  })

  it('still 410s a deleted org regardless of superadmin escalation', async () => {
    vi.mocked(orgRepoModule.getOrgById).mockResolvedValue(null) // org missing/deleted

    const mw = requireOrgPermission('org.delete')
    const req = makeOrgReq({ isSuperadmin: true, superadminHeader: 'on', orgId: 'gone' })
    const res = makeRes()
    let nextCalled = false
    await mw(req, res as unknown as Response, () => { nextCalled = true })
    expect(nextCalled).toBe(false)
    expect(res.statusCode).toBe(410)
  })
})

// ─── Bootstrap helper ───────────────────────────────────────────────

describe('parseInitialSuperadminsEnv', () => {
  it('parses comma-separated, trims, lowercases, dedupes, drops empties', () => {
    expect(parseInitialSuperadminsEnv('  A@x.test , b@x.test, A@x.test,, ,c@x.test'))
      .toEqual(['a@x.test', 'b@x.test', 'c@x.test'])
  })

  it('returns [] for undefined / empty input', () => {
    expect(parseInitialSuperadminsEnv(undefined)).toEqual([])
    expect(parseInitialSuperadminsEnv('')).toEqual([])
    expect(parseInitialSuperadminsEnv('   ,  , ')).toEqual([])
  })
})

// Mock the User collection. The bootstrap helper only touches
// `mongoose.connection.db.collection('users')` and the methods
// `updateOne`, `findOne` on it.
type UserRow = { _id: string; email: string; isSuperadmin?: boolean }

interface FakeUsersColl {
  rows: UserRow[]
  updateOne: ReturnType<typeof vi.fn>
  findOne: ReturnType<typeof vi.fn>
}

function makeUsersColl(initial: UserRow[]): FakeUsersColl {
  const coll = {
    rows: [...initial],
    updateOne: vi.fn(),
    findOne: vi.fn(),
  } as FakeUsersColl

  // Two filter shapes supported:
  //   1. `{ _id: <id> }` — the new seed's `updateOne` after resolving
  //      email → User row. Targets exactly one row.
  //   2. `{ email: { $regex: ... }, $or: [...] }` — the legacy
  //      bootstrap pattern (preserved for back-compat with any
  //      consumer that still uses it).
  coll.updateOne.mockImplementation(async (filter: any, update: any) => {
    if (typeof filter?._id === 'string') {
      const target = coll.rows.find((r) => r._id === filter._id)
      if (!target) return { matchedCount: 0, modifiedCount: 0 }
      if (update?.$set?.isSuperadmin === true) target.isSuperadmin = true
      return { matchedCount: 1, modifiedCount: 1 }
    }
    const regex: string | undefined = filter?.email?.$regex
    if (!regex) return { matchedCount: 0, modifiedCount: 0 }
    const re = new RegExp(regex, filter.email.$options ?? '')
    const candidates = coll.rows.filter((r) => re.test(r.email))
    const eligible = candidates.filter((r) => r.isSuperadmin !== true)
    if (candidates.length === 0) return { matchedCount: 0, modifiedCount: 0 }
    if (eligible.length === 0) return { matchedCount: 0, modifiedCount: 0 }
    const target = eligible[0]
    if (!target) return { matchedCount: 0, modifiedCount: 0 }
    if (update?.$set?.isSuperadmin === true) target.isSuperadmin = true
    return { matchedCount: 1, modifiedCount: 1 }
  })

  coll.findOne.mockImplementation(async (filter: any) => {
    const regex: string | undefined = filter?.email?.$regex
    if (!regex) return null
    const re = new RegExp(regex, filter.email.$options ?? '')
    return coll.rows.find((r) => re.test(r.email)) ?? null
  })

  return coll
}

// Mock mongoose.connection at module scope so all bootstrap tests
// share the override surface. Each test reassigns `currentUsersColl`
// in beforeEach.
let currentUsersColl: FakeUsersColl | null = null

vi.mock('mongoose', async () => {
  const actual = await vi.importActual<typeof import('mongoose')>('mongoose')
  return {
    ...actual,
    default: {
      ...(actual as unknown as { default: object }).default,
      connection: {
        get db() {
          return {
            collection: (name: string) => {
              if (name === 'users' && currentUsersColl) return currentUsersColl
              throw new Error(`[test] unexpected collection access: ${name}`)
            },
          }
        },
      },
    },
  }
})

// ─── Grant seed ─────────────────────────────────────────────────────────
//
// Combined first-boot seed. A review tightened this surface — see the
// function jsdoc for the four invariants. These tests pin them.

/** Add a minimal `find` to the fake users collection — the seed
 * walks `find({ isSuperadmin: true })` to upgrade pre-existing
 * flagged rows. */
function withFind(coll: FakeUsersColl): FakeUsersColl {
  ;(coll as unknown as { find: (...a: unknown[]) => unknown }).find = (...a: unknown[]) => {
    const filter = (a[0] ?? {}) as { isSuperadmin?: boolean }
    return {
      toArray: async () =>
        coll.rows.filter((r) => filter?.isSuperadmin === true && r.isSuperadmin === true),
    }
  }
  return coll
}

describe('runSuperadminGrantSeed', () => {
  const originalEnv = process.env.INITIAL_SUPERADMINS

  beforeEach(() => {
    grantRows.clear()
  })
  afterEach(() => {
    if (originalEnv === undefined) delete process.env.INITIAL_SUPERADMINS
    else process.env.INITIAL_SUPERADMINS = originalEnv
    currentUsersColl = null
  })

  it('first boot with env-listed emails: promotes User flags + seeds grants', async () => {
    process.env.INITIAL_SUPERADMINS = 'alice@x.test,bob@x.test'
    currentUsersColl = withFind(
      makeUsersColl([
        { _id: 'u1', email: 'alice@x.test' },
        { _id: 'u2', email: 'bob@x.test' },
      ]),
    )

    const result = await runSuperadminGrantSeed()
    expect(result.seeded).toBe(true)
    expect(result.grantsCreated).toBe(2)
    expect(result.envPromoted).toBe(2)
    expect(result.skippedReason).toBeNull()
    // Both users flagged.
    expect(currentUsersColl.rows.find((r) => r.email === 'alice@x.test')?.isSuperadmin).toBe(true)
    expect(currentUsersColl.rows.find((r) => r.email === 'bob@x.test')?.isSuperadmin).toBe(true)
    // Both grants stamped with the `system:bootstrap` grantor.
    expect([...grantRows.values()].every((g) => g.grantedBy === 'system:bootstrap')).toBe(true)
  })

  it('first boot with NO env: upgrades pre-existing isSuperadmin: true rows to grants', async () => {
    // Simulates an upgrade from a pre-grant deployment whose operator
    // wiped INITIAL_SUPERADMINS after the original promote ran.
    delete process.env.INITIAL_SUPERADMINS
    currentUsersColl = withFind(
      makeUsersColl([
        { _id: 'u1', email: 'alice@x.test', isSuperadmin: true },
      ]),
    )

    const result = await runSuperadminGrantSeed()
    expect(result.seeded).toBe(true)
    expect(result.grantsCreated).toBe(1)
    expect(result.envPromoted).toBe(0)
    expect(grantRows.has('u1')).toBe(true)
    expect(grantRows.get('u1')?.grantedBy).toBe('system:bootstrap')
  })

  it('idempotent: second invocation on non-empty grants collection skips (env ignored forever)', async () => {
    process.env.INITIAL_SUPERADMINS = 'alice@x.test'
    // Pre-populate the grant collection so the emptiness gate fails.
    grantRows.set('u1', { _id: 'g1', userId: 'u1', grantedBy: 'system:bootstrap', grantedAt: new Date() })
    currentUsersColl = withFind(makeUsersColl([]))

    const result = await runSuperadminGrantSeed()
    expect(result.seeded).toBe(false)
    expect(result.grantsCreated).toBe(0)
    expect(result.skippedReason).toBe('grants_collection_not_empty')
    // No new rows were added — the existing single row is untouched.
    expect(grantRows.size).toBe(1)
  })

  it('the load-bearing rule: env email added AFTER first boot is silently ignored', async () => {
    // First boot: empty env, no flagged users → no-op (collection
    // stays empty).
    delete process.env.INITIAL_SUPERADMINS
    currentUsersColl = withFind(makeUsersColl([]))
    let r = await runSuperadminGrantSeed()
    expect(r.seeded).toBe(false)
    expect(r.grantsCreated).toBe(0)

    // An operator manually grants someone via the admin UI → the
    // grant row lands in the collection.
    grantRows.set('u1', { _id: 'g1', userId: 'u1', grantedBy: 'sa-admin', grantedAt: new Date() })

    // Second boot: an operator adds a new email to the env. The
    // seed STILL ignores it — collection is non-empty. Critically,
    // the User flag is NOT flipped either (the Copilot-caught bug
    // in the pre-review shape).
    process.env.INITIAL_SUPERADMINS = 'new-person@x.test'
    currentUsersColl = withFind(
      makeUsersColl([{ _id: 'u2', email: 'new-person@x.test' }]),
    )

    r = await runSuperadminGrantSeed()
    expect(r.seeded).toBe(false)
    expect(r.skippedReason).toBe('grants_collection_not_empty')
    // The new email never became a grant.
    expect(grantRows.has('u2')).toBe(false)
    // AND the new email never got isSuperadmin: true flipped — without
    // this assertion the Copilot-caught hole reopens.
    expect(currentUsersColl.rows.find((r) => r.email === 'new-person@x.test')?.isSuperadmin).not.toBe(true)
  })

  it('missing email is reported in envMissing and does not throw', async () => {
    process.env.INITIAL_SUPERADMINS = 'alice@x.test,ghost@x.test'
    currentUsersColl = withFind(
      makeUsersColl([{ _id: 'u1', email: 'alice@x.test' }]),
    )

    const result = await runSuperadminGrantSeed()
    expect(result.envPromoted).toBe(1)
    expect(result.envMissing).toEqual(['ghost@x.test'])
    expect(grantRows.size).toBe(1)
  })

  it('matches emails case-insensitively (env entries lowercased; stored case preserved)', async () => {
    process.env.INITIAL_SUPERADMINS = 'Alice@X.Test'
    currentUsersColl = withFind(
      makeUsersColl([{ _id: 'u1', email: 'alice@x.TEST' }]),
    )

    const result = await runSuperadminGrantSeed()
    expect(result.envPromoted).toBe(1)
    expect(grantRows.has('u1')).toBe(true)
  })

  it('tolerates a grant another server wrote first, instead of failing the boot', async () => {
    process.env.INITIAL_SUPERADMINS = 'alice@x.test'
    currentUsersColl = withFind(makeUsersColl([{ _id: 'u1', email: 'alice@x.test' }]))
    const { createGrant, SuperadminGrantAlreadyExistsError } = await import(
      '@server/domain/superadminGrants/index.js'
    )
    vi.mocked(createGrant).mockRejectedValueOnce(new SuperadminGrantAlreadyExistsError('u1'))

    await expect(runSuperadminGrantSeed()).resolves.toMatchObject({ skippedReason: null })
  })

  it('zero-grant first boot (empty env AND no pre-existing flagged users) reports seeded:false', async () => {
    delete process.env.INITIAL_SUPERADMINS
    currentUsersColl = withFind(makeUsersColl([]))
    const result = await runSuperadminGrantSeed()
    expect(result.seeded).toBe(false)
    expect(result.grantsCreated).toBe(0)
    // No skippedReason because the gate didn't trip — the pass ran and
    // produced zero grants legitimately (a fresh deployment whose
    // operator hasn't seeded the env yet).
    expect(result.skippedReason).toBeNull()
  })
})
