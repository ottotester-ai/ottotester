/**
 * /api/admin/audit — read endpoint tests.
 *
 * Pattern matches `adminAppSettings.test.ts` / `adminPricing.test.ts`:
 * the auth middleware is stubbed at module level (no Better Auth
 * needed), and `auditRepo.query` is replaced with a vi.fn so we can
 * pin (a) the filter passthrough contract — query params map to
 * `AuditQueryFilter` fields one-for-one — and (b) the pagination
 * clamps without standing up Mongo.
 *
 * Coverage:
 *   - Filter passthrough — each query param surfaces as the right
 *     `AuditQueryFilter` field.
 *   - Pagination clamps (limit > MAX → MAX; negative → 400).
 *   - Date validation (invalid `since` / `until` → 400 naming the
 *     field).
 *   - sortDir whitelist.
 *   - No audit row is written on read (the route MUST NOT call
 *     `auditRepo.record` — would recurse on every page load).
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Types } from 'mongoose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuditEvent, AuditQueryFilter, AuditQueryOptions } from '@server/infrastructure/audit/index.js'

// ── Auth middleware stub ───────────────────────────────────────────────

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'sa-1', email: 'sa@x.io', isSuperadmin: true }
    next()
  },
  // The audit route uses the no-access-log variant of requireSuperadmin
  // (see audit.ts header for the no-recursion contract). The REAL
  // middleware behavior — that it gates correctly AND skips the audit
  // record — is pinned by `audit-wiring.test.ts`. Here we stub it as
  // a pass-through so the route handler's validation / query logic is
  // what gets exercised.
  requireSuperadminWithoutAccessLog: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'sa-1', email: 'sa@x.io', isSuperadmin: true }
    next()
  },
}))

// ── Audit repo stub ────────────────────────────────────────────────────
// Replace BOTH `query` (driven per-test) and `record` (must NOT be
// called on a read). The record vi.fn lets the read-side recursion
// guard be asserted explicitly.

const auditState = vi.hoisted(() => ({
  query: vi.fn(),
  count: vi.fn(),
  record: vi.fn().mockResolvedValue({}),
}))

vi.mock('@server/infrastructure/audit/repo.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/infrastructure/audit/repo.js')
  >('@server/infrastructure/audit/repo.js')
  return {
    ...actual,
    auditRepo: { query: auditState.query, count: auditState.count, record: auditState.record },
  }
})

// ── Domain repo stubs (context resolver) ──────────────────────────────
// The audit route's chain resolver pulls names from the variant /
// app / workspace / org domain repos. Default each batch lookup to
// `[]` so tests that don't care about contexts see the fail-soft
// `{}` outcome; tests that DO care drive the per-call return via
// mockResolvedValueOnce.

const variantState = vi.hoisted(() => ({ findManyByIds: vi.fn() }))
const applicationState = vi.hoisted(() => ({ findManyByIds: vi.fn() }))
const workspaceState = vi.hoisted(() => ({ getWorkspacesByIdsIncludingDeleted: vi.fn() }))
const orgState = vi.hoisted(() => ({ getOrgsByIdsIncludingDeleted: vi.fn() }))

vi.mock('@server/domain/variants/variantRepository.js', () => ({
  findManyByIds: variantState.findManyByIds,
}))
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  findManyByIds: applicationState.findManyByIds,
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  getWorkspacesByIdsIncludingDeleted: workspaceState.getWorkspacesByIdsIncludingDeleted,
}))
vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  getOrgsByIdsIncludingDeleted: orgState.getOrgsByIdsIncludingDeleted,
}))

const adminAuditRouter = (await import('@server/routes/admin/audit.js')).default

function makeEvent(partial: Partial<AuditEvent> & { _id?: Types.ObjectId }): AuditEvent {
  const now = new Date('2026-05-15T10:00:00Z')
  return {
    _id: partial._id ?? new Types.ObjectId(),
    ts: now,
    actorUserId: 'u-1',
    action: 'org.created',
    targetType: 'org',
    targetId: 'org-1',
    result: 'success',
    createdAt: now,
    updatedAt: now,
    ...partial,
  } as AuditEvent
}

async function startServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const app: Express = express()
  app.use(express.json())
  app.use('/api/admin/audit', adminAuditRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/api/admin/audit`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  }
}

beforeEach(() => {
  auditState.query.mockReset()
  auditState.query.mockResolvedValue([])
  auditState.count.mockReset()
  auditState.count.mockResolvedValue(0)
  auditState.record.mockClear()
  variantState.findManyByIds.mockReset()
  variantState.findManyByIds.mockResolvedValue([])
  applicationState.findManyByIds.mockReset()
  applicationState.findManyByIds.mockResolvedValue([])
  workspaceState.getWorkspacesByIdsIncludingDeleted.mockReset()
  workspaceState.getWorkspacesByIdsIncludingDeleted.mockResolvedValue([])
  orgState.getOrgsByIdsIncludingDeleted.mockReset()
  orgState.getOrgsByIdsIncludingDeleted.mockResolvedValue([])
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Filter passthrough ─────────────────────────────────────────────────

describe('GET /api/admin/audit — filter passthrough', () => {
  it('passes every supported filter field through to auditRepo.query', async () => {
    const { url, close } = await startServer()
    try {
      const since = '2026-05-01T00:00:00.000Z'
      const until = '2026-05-15T00:00:00.000Z'
      const qs = new URLSearchParams({
        // actorUserId is now interpreted as a PREFIX (server requires
        // ≥ 5 chars to keep the regex-anchored match selective).
        actorUserId: 'user-1234',
        actorOrgId: 'o-99',
        action: 'member.invited',
        targetType: 'invitation',
        targetId: 'inv-1',
        since,
        until,
      })
      const res = await fetch(`${url}?${qs.toString()}`)
      expect(res.status).toBe(200)
      expect(auditState.query).toHaveBeenCalledTimes(1)
      const [filterArg, optsArg] = auditState.query.mock.calls[0] as [AuditQueryFilter, AuditQueryOptions]
      // Server translates the URL `actorUserId` param to the
      // `actorUserIdPrefix` repo field — the repo anchors a regex
      // at the start so `{actorUserId: 1, ts: -1}` still serves
      // the lookup.
      expect(filterArg.actorUserIdPrefix).toBe('user-1234')
      expect(filterArg.actorUserId).toBeUndefined()
      expect(filterArg.actorOrgId).toBe('o-99')
      expect(filterArg.action).toBe('member.invited')
      expect(filterArg.targetType).toBe('invitation')
      expect(filterArg.targetId).toBe('inv-1')
      expect(filterArg.since instanceof Date).toBe(true)
      expect(filterArg.since!.toISOString()).toBe(since)
      expect(filterArg.until instanceof Date).toBe(true)
      expect(filterArg.until!.toISOString()).toBe(until)
      // Defaults for pagination.
      expect(optsArg.limit).toBe(100)
      expect(optsArg.offset).toBe(0)
    } finally {
      await close()
    }
  })

  it('rejects actorUserId shorter than 5 chars (not selective enough)', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?actorUserId=u-42`)
      expect(res.status).toBe(400)
      expect((await res.json() as { error: string }).error).toMatch(/at least 5/i)
      expect(auditState.query).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('rejects actorUserId + actorEmail together (mutually exclusive)', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?actorUserId=user-1234&actorEmail=a@b.io`)
      expect(res.status).toBe(400)
      expect((await res.json() as { error: string }).error).toMatch(/actorUserId OR actorEmail/i)
      expect(auditState.query).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('rejects actorEmail without `@`', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?actorEmail=not-an-email`)
      expect(res.status).toBe(400)
      expect((await res.json() as { error: string }).error).toMatch(/must contain @/i)
      expect(auditState.query).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('treats empty-string filter params as absent (cleared UI fields)', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?actorUserId=&action=&targetType=`)
      expect(res.status).toBe(200)
      const [filterArg] = auditState.query.mock.calls[0] as [AuditQueryFilter]
      expect(filterArg.actorUserIdPrefix).toBeUndefined()
      expect(filterArg.action).toBeUndefined()
      expect(filterArg.targetType).toBeUndefined()
    } finally {
      await close()
    }
  })

  it('returns the events from the repo in the response body', async () => {
    const ev = makeEvent({ actorUserId: 'u-2', action: 'org.updated' })
    auditState.query.mockResolvedValueOnce([ev])
    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { events: AuditEvent[]; limit: number; offset: number }
      expect(body.events).toHaveLength(1)
      expect(body.events[0].actorUserId).toBe('u-2')
      expect(body.events[0].action).toBe('org.updated')
      expect(body.limit).toBe(100)
      expect(body.offset).toBe(0)
    } finally {
      await close()
    }
  })
})

// ── Pagination ─────────────────────────────────────────────────────────

describe('GET /api/admin/audit — pagination', () => {
  it('clamps limit above 1000 to 1000', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?limit=5000`)
      expect(res.status).toBe(200)
      const [, optsArg] = auditState.query.mock.calls[0] as [AuditQueryFilter, AuditQueryOptions]
      expect(optsArg.limit).toBe(1000)
    } finally {
      await close()
    }
  })

  it('honors a limit at or below the cap verbatim', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?limit=42`)
      expect(res.status).toBe(200)
      const [, optsArg] = auditState.query.mock.calls[0] as [AuditQueryFilter, AuditQueryOptions]
      expect(optsArg.limit).toBe(42)
    } finally {
      await close()
    }
  })

  it('rejects a negative limit with 400', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?limit=-1`)
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/limit/)
      expect(auditState.query).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('rejects a non-integer limit with 400', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?limit=abc`)
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/limit/)
    } finally {
      await close()
    }
  })

  it('honors offset passthrough', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?offset=200`)
      expect(res.status).toBe(200)
      const [, optsArg] = auditState.query.mock.calls[0] as [AuditQueryFilter, AuditQueryOptions]
      expect(optsArg.offset).toBe(200)
    } finally {
      await close()
    }
  })

  it('rejects a negative offset with 400', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?offset=-5`)
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/offset/)
    } finally {
      await close()
    }
  })

  it('accepts sortDir=asc and sortDir=desc', async () => {
    const { url, close } = await startServer()
    try {
      const r1 = await fetch(`${url}?sortDir=asc`)
      expect(r1.status).toBe(200)
      const [, opts1] = auditState.query.mock.calls[0] as [AuditQueryFilter, AuditQueryOptions]
      expect(opts1.sortDir).toBe('asc')

      const r2 = await fetch(`${url}?sortDir=desc`)
      expect(r2.status).toBe(200)
      const [, opts2] = auditState.query.mock.calls[1] as [AuditQueryFilter, AuditQueryOptions]
      expect(opts2.sortDir).toBe('desc')
    } finally {
      await close()
    }
  })

  it('rejects an unknown sortDir value with 400', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?sortDir=sideways`)
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/sortDir/)
    } finally {
      await close()
    }
  })
})

// ── Date validation ────────────────────────────────────────────────────

describe('GET /api/admin/audit — date validation', () => {
  it('rejects an unparseable `since` with 400 naming the field', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?since=not-a-date`)
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/since/)
      expect(body.error).toMatch(/ISO 8601/)
      expect(auditState.query).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('rejects an unparseable `until` with 400 naming the field', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?until=garbage`)
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/until/)
    } finally {
      await close()
    }
  })

  it('accepts a relative-date-shaped value that `new Date()` can parse', async () => {
    const { url, close } = await startServer()
    try {
      // `2026-05-01` (date-only) is acceptable; pin the filter still
      // arrives as a Date instance so the resulting Mongo $gte/$lt
      // uses Date semantics rather than string comparison.
      const res = await fetch(`${url}?since=2026-05-01`)
      expect(res.status).toBe(200)
      const [filterArg] = auditState.query.mock.calls[0] as [AuditQueryFilter]
      expect(filterArg.since instanceof Date).toBe(true)
    } finally {
      await close()
    }
  })

  it('rejects non-ISO date strings even when `new Date()` would accept them', async () => {
    // Bare `new Date(...)` accepts US-locale
    // slash dates, RFC 2822, and other implementation-defined formats
    // — silently coercing them violates the endpoint's "ISO 8601
    // only" contract. The regex gate rejects these explicitly.
    const { url, close } = await startServer()
    try {
      // US-locale slash date — accepted by `new Date()` in many runtimes.
      const r1 = await fetch(`${url}?since=05/01/2026`)
      expect(r1.status).toBe(400)
      expect((await r1.json() as { error: string }).error).toMatch(/since.*ISO 8601/)
      // RFC 2822 — same story.
      const r2 = await fetch(`${url}?since=${encodeURIComponent('Fri, 01 May 2026 00:00:00 GMT')}`)
      expect(r2.status).toBe(400)
      // Structurally-OK-but-impossible date (the regex passes but
      // `new Date()` returns NaN).
      const r3 = await fetch(`${url}?since=2026-13-99`)
      expect(r3.status).toBe(400)
    } finally {
      await close()
    }
  })
})

// ── targetId / targetType pairing ───────────────────────────────────────

describe('GET /api/admin/audit — targetId requires targetType', () => {
  it('rejects targetId without targetType (no index path serves the lookup)', async () => {
    // The only target-related compound index is
    // `{ targetType, targetId, ts }`. A targetId-only query would
    // scan the whole audit collection. Reject at the route layer.
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?targetId=org-123`)
      expect(res.status).toBe(400)
      expect((await res.json() as { error: string }).error).toMatch(/targetId requires targetType/i)
      expect(auditState.query).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('accepts targetId when targetType is also provided', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?targetType=org&targetId=org-123`)
      expect(res.status).toBe(200)
      const [filterArg] = auditState.query.mock.calls[0] as [AuditQueryFilter]
      expect(filterArg.targetType).toBe('org')
      expect(filterArg.targetId).toBe('org-123')
    } finally {
      await close()
    }
  })

  it('accepts targetType alone (it can index without targetId)', async () => {
    // `{ targetType, targetId, ts }` index serves a leading-prefix
    // query on targetType alone.
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?targetType=org`)
      expect(res.status).toBe(200)
      const [filterArg] = auditState.query.mock.calls[0] as [AuditQueryFilter]
      expect(filterArg.targetType).toBe('org')
      expect(filterArg.targetId).toBeUndefined()
    } finally {
      await close()
    }
  })
})

// ── No audit row written on read (recursion guard) ─────────────────────

describe('GET /api/admin/audit — read does NOT write an audit row', () => {
  it('never calls auditRepo.record on a successful read', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      // The reader MUST NOT log itself — every page load would
      // generate more rows to render. Operational visibility lives
      // in the request log instead.
      expect(auditState.record).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('never calls auditRepo.record on a validation-rejected read', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?since=garbage`)
      expect(res.status).toBe(400)
      expect(auditState.record).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })
})

// ── actorEmail resolution + actors enrichment (happy path) ─────────────

describe('GET /api/admin/audit — actorEmail resolution', () => {
  // Mock the raw `mongoose.connection.db.collection('users').find(...)`
  // chain that resolveEmailToIds / resolveActors call. Direct
  // property assignment is the simplest reliable shape — `vi.spyOn`
  // on a getter only works when the property already exists, and
  // mongoose's `.db` is undefined until a real connection is made.
  // We restore the original in afterEach.
  const mongooseLib = require('mongoose') as typeof import('mongoose')
  let originalDb: unknown

  function mockUsersCollection(handler: {
    findByEmail?: () => Array<{ _id: unknown }>
    findByIds?: () => Array<{ _id: unknown; email?: string; name?: string }>
    dbAvailable?: boolean
  }) {
    const dbAvailable = handler.dbAvailable !== false
    const find = vi.fn().mockImplementation((filter: Record<string, unknown>) => {
      const byEmail = (filter as { email?: unknown }).email !== undefined
      const rows = byEmail
        ? (handler.findByEmail ? handler.findByEmail() : [])
        : (handler.findByIds ? handler.findByIds() : [])
      return { toArray: vi.fn().mockResolvedValue(rows) }
    })
    const conn = mongooseLib.connection as unknown as { db: unknown }
    conn.db = dbAvailable
      ? { collection: vi.fn().mockReturnValue({ find }) }
      : undefined
    return { find }
  }

  beforeEach(() => {
    originalDb = (mongooseLib.connection as unknown as { db: unknown }).db
    // The resolveActors call after a successful query falls through
    // to the users collection too — default to "no users" so tests
    // that don't care about actor enrichment don't get tripped.
    mockUsersCollection({ findByIds: () => [] })
  })

  afterEach(() => {
    ;(mongooseLib.connection as unknown as { db: unknown }).db = originalDb
  })

  it('resolves actorEmail → actorUserIdIn before calling auditRepo.query', async () => {
    mockUsersCollection({
      findByEmail: () => [
        { _id: 'user-resolved-1' },
        { _id: 'user-resolved-2' },
      ],
      findByIds: () => [],
    })
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?actorEmail=alice%40x.io`)
      expect(res.status).toBe(200)
      const [filterArg] = auditState.query.mock.calls[0] as [AuditQueryFilter]
      expect(filterArg.actorUserIdIn).toEqual(['user-resolved-1', 'user-resolved-2'])
      // The route did NOT pass through actorUserId / Prefix.
      expect(filterArg.actorUserId).toBeUndefined()
      expect(filterArg.actorUserIdPrefix).toBeUndefined()
    } finally {
      await close()
    }
  })

  it('short-circuits to empty events when actorEmail resolves to no users', async () => {
    mockUsersCollection({ findByEmail: () => [] })
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?actorEmail=nobody%40x.io`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { events: unknown[]; actors: Record<string, unknown> }
      expect(body.events).toEqual([])
      expect(body.actors).toEqual({})
      // auditRepo.query was NOT called — the short-circuit avoided
      // the audit lookup entirely.
      expect(auditState.query).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('returns 500 when the users collection is unavailable during email resolution', async () => {
    // A missing DB MUST NOT silently
    // return "no matches" (false negative). Throws → route 500s.
    mockUsersCollection({ dbAvailable: false })
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}?actorEmail=alice%40x.io`)
      expect(res.status).toBe(500)
      const body = (await res.json()) as { error: string; message: string }
      expect(body.error).toMatch(/Failed to query audit events/i)
      expect(body.message).toMatch(/users collection unavailable/i)
    } finally {
      await close()
    }
  })

  it('populates the `actors` response map from the users collection', async () => {
    auditState.query.mockResolvedValueOnce([
      makeEvent({ actorUserId: 'user-1' }),
      makeEvent({ actorUserId: 'user-2' }),
      makeEvent({ actorUserId: 'user-1' }), // duplicate id — distinct set only
    ])
    mockUsersCollection({
      findByIds: () => [
        { _id: 'user-1', email: 'alice@x.io', name: 'Alice' },
        { _id: 'user-2', email: 'bob@x.io' }, // no name — still valid
      ],
    })
    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        actors: Record<string, { email?: string; name?: string }>
      }
      expect(body.actors['user-1']).toEqual({ email: 'alice@x.io', name: 'Alice' })
      expect(body.actors['user-2']).toEqual({ email: 'bob@x.io' })
    } finally {
      await close()
    }
  })
})

// ── 500 on repo failure ────────────────────────────────────────────────

describe('GET /api/admin/audit — failure propagation', () => {
  it('returns 500 when the repo throws', async () => {
    auditState.query.mockRejectedValueOnce(new Error('mongo down'))
    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(500)
      const body = (await res.json()) as { error: string; message: string }
      expect(body.error).toMatch(/Failed to query audit events/i)
      expect(body.message).toBe('mongo down')
    } finally {
      await close()
    }
  })
})

// ── Response shape: contexts field ─────────────────────────────────────

describe('GET /api/admin/audit — context chain resolution', () => {
  it('returns a `contexts` map in the response', async () => {
    // SHAPE pin — `contexts` is always present (never undefined) so
    // the frontend can `res.contexts ?? {}` defensively without a
    // server-side absence becoming a render bug.
    auditState.query.mockResolvedValueOnce([makeEvent({ actorUserId: 'u-1' })])
    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { contexts: Record<string, unknown> }
      expect(body.contexts).toBeDefined()
      expect(typeof body.contexts).toBe('object')
    } finally {
      await close()
    }
  })

  it('resolves the full chain for a `variant_test_data` event', async () => {
    // Pin the success path through the
    // 4-layer batch resolver (variant → app → workspace → org).
    const evId = new Types.ObjectId()
    auditState.query.mockResolvedValueOnce([
      makeEvent({ _id: evId, targetType: 'variant_test_data', targetId: 'var-1' }),
    ])
    variantState.findManyByIds.mockResolvedValueOnce([
      { _id: 'var-1', name: 'Staging Chrome', applicationId: 'app-1', workspaceId: 'ws-1' },
    ])
    applicationState.findManyByIds.mockResolvedValueOnce([
      { _id: 'app-1', name: 'Checkout App', workspaceId: 'ws-1' },
    ])
    workspaceState.getWorkspacesByIdsIncludingDeleted.mockResolvedValueOnce([
      { _id: 'ws-1', name: 'QA Workspace', orgId: 'org-1' },
    ])
    orgState.getOrgsByIdsIncludingDeleted.mockResolvedValueOnce([
      { _id: 'org-1', name: 'Acme Corp' },
    ])

    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        contexts: Record<string, {
          org?: { id: string; name: string }
          workspace?: { id: string; name: string }
          app?: { id: string; name: string }
          variant?: { id: string; name: string }
        }>
      }
      const ctx = body.contexts[evId.toHexString()]
      expect(ctx).toBeDefined()
      expect(ctx.variant).toEqual({ id: 'var-1', name: 'Staging Chrome' })
      expect(ctx.app).toEqual({ id: 'app-1', name: 'Checkout App' })
      expect(ctx.workspace).toEqual({ id: 'ws-1', name: 'QA Workspace' })
      expect(ctx.org).toEqual({ id: 'org-1', name: 'Acme Corp' })
    } finally {
      await close()
    }
  })

  it('resolves app → workspace → org chain for an `app` target', async () => {
    const evId = new Types.ObjectId()
    auditState.query.mockResolvedValueOnce([
      makeEvent({ _id: evId, targetType: 'app', targetId: 'app-1' }),
    ])
    applicationState.findManyByIds.mockResolvedValueOnce([
      { _id: 'app-1', name: 'Checkout App', workspaceId: 'ws-1' },
    ])
    workspaceState.getWorkspacesByIdsIncludingDeleted.mockResolvedValueOnce([
      { _id: 'ws-1', name: 'QA Workspace', orgId: 'org-1' },
    ])
    orgState.getOrgsByIdsIncludingDeleted.mockResolvedValueOnce([
      { _id: 'org-1', name: 'Acme Corp' },
    ])

    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      const body = (await res.json()) as { contexts: Record<string, { app?: unknown; workspace?: unknown; org?: unknown; variant?: unknown }> }
      const ctx = body.contexts[evId.toHexString()]
      expect(ctx.app).toEqual({ id: 'app-1', name: 'Checkout App' })
      expect(ctx.workspace).toEqual({ id: 'ws-1', name: 'QA Workspace' })
      expect(ctx.org).toEqual({ id: 'org-1', name: 'Acme Corp' })
      expect(ctx.variant).toBeUndefined()
    } finally {
      await close()
    }
  })

  it('resolves workspace → org chain for a `workspace` target', async () => {
    const evId = new Types.ObjectId()
    auditState.query.mockResolvedValueOnce([
      makeEvent({ _id: evId, targetType: 'workspace', targetId: 'ws-1' }),
    ])
    workspaceState.getWorkspacesByIdsIncludingDeleted.mockResolvedValueOnce([
      { _id: 'ws-1', name: 'QA Workspace', orgId: 'org-1' },
    ])
    orgState.getOrgsByIdsIncludingDeleted.mockResolvedValueOnce([
      { _id: 'org-1', name: 'Acme Corp' },
    ])

    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      const body = (await res.json()) as { contexts: Record<string, { workspace?: unknown; org?: unknown; app?: unknown; variant?: unknown }> }
      const ctx = body.contexts[evId.toHexString()]
      expect(ctx.workspace).toEqual({ id: 'ws-1', name: 'QA Workspace' })
      expect(ctx.org).toEqual({ id: 'org-1', name: 'Acme Corp' })
      expect(ctx.app).toBeUndefined()
      expect(ctx.variant).toBeUndefined()
    } finally {
      await close()
    }
  })

  it('resolves org name for an `org` target', async () => {
    const evId = new Types.ObjectId()
    auditState.query.mockResolvedValueOnce([
      makeEvent({ _id: evId, targetType: 'org', targetId: 'org-1' }),
    ])
    orgState.getOrgsByIdsIncludingDeleted.mockResolvedValueOnce([
      { _id: 'org-1', name: 'Acme Corp' },
    ])

    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      const body = (await res.json()) as { contexts: Record<string, { org?: unknown; workspace?: unknown }> }
      const ctx = body.contexts[evId.toHexString()]
      expect(ctx.org).toEqual({ id: 'org-1', name: 'Acme Corp' })
      expect(ctx.workspace).toBeUndefined()
    } finally {
      await close()
    }
  })

  it('falls back to actorOrgId → org name when the target has no chain', async () => {
    // `model_pricing` is a system-level target type — no chain
    // applies. The resolver should still surface the actor's org
    // via actorOrgId so the context column isn't completely empty
    // for routine admin actions.
    const evId = new Types.ObjectId()
    auditState.query.mockResolvedValueOnce([
      makeEvent({
        _id: evId,
        targetType: 'model_pricing',
        targetId: 'gpt-4',
        actorOrgId: 'org-actor',
      }),
    ])
    orgState.getOrgsByIdsIncludingDeleted.mockResolvedValueOnce([
      { _id: 'org-actor', name: 'Actor Org' },
    ])

    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      const body = (await res.json()) as { contexts: Record<string, { org?: unknown; workspace?: unknown; app?: unknown; variant?: unknown }> }
      const ctx = body.contexts[evId.toHexString()]
      expect(ctx.org).toEqual({ id: 'org-actor', name: 'Actor Org' })
      // No chain → other layers absent.
      expect(ctx.workspace).toBeUndefined()
      expect(ctx.app).toBeUndefined()
      expect(ctx.variant).toBeUndefined()
    } finally {
      await close()
    }
  })

  it('uses batch lookups (one Mongo round-trip per layer, not N parallel point lookups)', async () => {
    // Performance pin: at limit=1000 the prior implementation could
    // fan out into thousands of concurrent point queries. The
    // batched implementation issues at most 4 calls (one per layer)
    // regardless of page size.
    auditState.query.mockResolvedValueOnce([
      makeEvent({ _id: new Types.ObjectId(), targetType: 'variant_test_data', targetId: 'var-1' }),
      makeEvent({ _id: new Types.ObjectId(), targetType: 'variant_test_data', targetId: 'var-2' }),
      makeEvent({ _id: new Types.ObjectId(), targetType: 'variant_test_data', targetId: 'var-3' }),
    ])
    const { url, close } = await startServer()
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      // Exactly one call per layer, regardless of how many distinct
      // ids are passed in.
      expect(variantState.findManyByIds).toHaveBeenCalledTimes(1)
      expect(applicationState.findManyByIds).toHaveBeenCalledTimes(1)
      expect(workspaceState.getWorkspacesByIdsIncludingDeleted).toHaveBeenCalledTimes(1)
      expect(orgState.getOrgsByIdsIncludingDeleted).toHaveBeenCalledTimes(1)
      // And the variant call carried all 3 distinct ids in a single $in.
      const [varIds] = variantState.findManyByIds.mock.calls[0] as [string[]]
      expect(varIds.sort()).toEqual(['var-1', 'var-2', 'var-3'])
    } finally {
      await close()
    }
  })
})

// ── Count endpoint ─────────────────────────────────────────────────────

describe('GET /api/admin/audit/count — filter passthrough + response shape', () => {
  it('passes filter fields through to auditRepo.count and returns { count }', async () => {
    auditState.count.mockResolvedValueOnce(42)
    const { url, close } = await startServer()
    try {
      const since = '2026-05-15T10:00:00.000Z'
      const qs = new URLSearchParams({
        action: 'org.created',
        targetType: 'org',
        since,
      })
      const res = await fetch(`${url}/count?${qs.toString()}`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { count: number }
      expect(body.count).toBe(42)
      expect(auditState.count).toHaveBeenCalledTimes(1)
      const [filterArg] = auditState.count.mock.calls[0]
      expect(filterArg.action).toBe('org.created')
      expect(filterArg.targetType).toBe('org')
      expect(filterArg.since instanceof Date).toBe(true)
      expect(filterArg.since.toISOString()).toBe(since)
    } finally {
      await close()
    }
  })

  it('rejects requests without `since` (400 — every count must be bounded by a time predicate)', async () => {
    // Without `since`, a caller could
    // trigger an effectively-full `countDocuments({})` on the
    // unbounded audit collection. The badge poller always supplies
    // `since=topRowTs`; rejecting bare /count keeps the public
    // endpoint cheap.
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/count`)
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toMatch(/since is required/i)
      expect(auditState.count).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('rejects invalid since with 400 (same validation as GET /)', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/count?since=not-a-date`)
      expect(res.status).toBe(400)
      expect(auditState.count).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('rejects actorUserId + actorEmail together (shared validator)', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/count?actorUserId=user-1234&actorEmail=a@b.io&since=2026-05-15T00:00:00.000Z`)
      expect(res.status).toBe(400)
      expect(auditState.count).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('does not accept pagination knobs (limit / offset / sortDir are ignored, count is filter-only)', async () => {
    auditState.count.mockResolvedValueOnce(7)
    const { url, close } = await startServer()
    try {
      // These extra params should be silently dropped — the filter
      // validator never reads them. Pin behavior so a future
      // refactor doesn't accidentally honor (and bill for) them.
      const since = '2026-05-15T00:00:00.000Z'
      const res = await fetch(`${url}/count?limit=5000&offset=999&sortDir=asc&since=${since}`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { count: number }
      expect(body.count).toBe(7)
      // Sanity: the call argument is a filter, not a paginated query.
      const [filterArg] = auditState.count.mock.calls[0]
      expect(filterArg.limit).toBeUndefined()
      expect(filterArg.offset).toBeUndefined()
    } finally {
      await close()
    }
  })

  it('returns 500 when the repo throws', async () => {
    auditState.count.mockRejectedValueOnce(new Error('mongo down'))
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/count?since=2026-05-15T00:00:00.000Z`)
      expect(res.status).toBe(500)
      const body = (await res.json()) as { error: string; message: string }
      expect(body.error).toMatch(/Failed to count audit events/i)
      expect(body.message).toBe('mongo down')
    } finally {
      await close()
    }
  })

  it('never calls auditRepo.record on a count request (recursion guard)', async () => {
    const { url, close } = await startServer()
    try {
      const res = await fetch(`${url}/count?since=2026-05-15T00:00:00.000Z`)
      expect(res.status).toBe(200)
      expect(auditState.record).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })
})
