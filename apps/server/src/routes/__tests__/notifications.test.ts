/**
 * /api/me/notifications route integration.
 *
 * Mocks the notification repo and auth middleware so the test
 * exercises the request/response shapes (limit clamping, cursor
 * parsing, ownership wiring) without touching Mongo.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  listForUser: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
  unreadCount: vi.fn<(...a: unknown[]) => Promise<number>>(),
  markRead: vi.fn<(...a: unknown[]) => Promise<boolean>>(),
  markAllRead: vi.fn<(...a: unknown[]) => Promise<number>>(),
}))

vi.mock('@server/domain/notifications/notificationRepository.js', () => ({
  listForUser: (...a: unknown[]) => hoisted.listForUser(...a),
  unreadCount: (...a: unknown[]) => hoisted.unreadCount(...a),
  markRead: (...a: unknown[]) => hoisted.markRead(...a),
  markAllRead: (...a: unknown[]) => hoisted.markAllRead(...a),
}))

// Repos that the rest of me.ts imports — stub them out so the import
// doesn't crash on real Mongo connections.
vi.mock('@server/domain/orgs/orgRepository.js', () => ({ listOrgsForUser: vi.fn() }))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({ listWorkspacesInOrgs: vi.fn() }))
vi.mock('@server/domain/workspaces/memberships/index.js', () => ({
  listDirectMembershipsForUser: vi.fn(),
  listTeamGrantsForWorkspaces: vi.fn(),
  maxRole: vi.fn(),
}))
vi.mock('@server/domain/teams/index.js', () => ({ listTeamsForUser: vi.fn() }))

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = (
    req: express.Request,
    _res: express.Response,
    next: express.NextFunction,
  ) => {
    ;(req as unknown as { user: { id: string } }).user = { id: 'u-1' }
    next()
  }
  return { requireSession: passthrough }
})

let server: ReturnType<typeof createServer> | null = null
let url = ''

beforeEach(async () => {
  hoisted.listForUser.mockReset()
  hoisted.unreadCount.mockReset()
  hoisted.markRead.mockReset()
  hoisted.markAllRead.mockReset()

  const mod = await import('@server/routes/me.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/me', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/me/notifications`
})

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = null
  }
})

describe('GET /api/me/notifications', () => {
  it('returns items from the repo with default limit', async () => {
    hoisted.listForUser.mockResolvedValue([
      { _id: 'n-1', userId: 'u-1', eventType: 'run.failed', read: false },
    ])

    const res = await fetch(url)
    const body = (await res.json()) as { items: unknown[] }

    expect(res.status).toBe(200)
    expect(body.items).toHaveLength(1)
    const opts = hoisted.listForUser.mock.calls[0]![1] as { limit: number; before?: Date }
    expect(opts.limit).toBe(20)
    expect(opts.before).toBeUndefined()
  })

  it('clamps limit to the [1, 100] range', async () => {
    hoisted.listForUser.mockResolvedValue([])
    await fetch(`${url}?limit=500`)
    expect((hoisted.listForUser.mock.calls[0]![1] as { limit: number }).limit).toBe(100)

    await fetch(`${url}?limit=0`)
    expect((hoisted.listForUser.mock.calls[1]![1] as { limit: number }).limit).toBe(1)
  })

  it('parses a valid ISO `before` cursor', async () => {
    hoisted.listForUser.mockResolvedValue([])
    const cursor = '2026-05-18T12:00:00Z'
    await fetch(`${url}?before=${encodeURIComponent(cursor)}`)
    const opts = hoisted.listForUser.mock.calls[0]![1] as { before?: Date }
    expect(opts.before).toBeInstanceOf(Date)
    expect(opts.before?.toISOString()).toBe('2026-05-18T12:00:00.000Z')
  })

  it('400s on a malformed `before` cursor', async () => {
    const res = await fetch(`${url}?before=not-a-date`)
    expect(res.status).toBe(400)
    expect(hoisted.listForUser).not.toHaveBeenCalled()
  })

  it('passes the session userId, not a query param', async () => {
    hoisted.listForUser.mockResolvedValue([])
    // Try to pass a userId — the route must IGNORE it.
    await fetch(`${url}?userId=someone-else`)
    expect(hoisted.listForUser.mock.calls[0]![0]).toBe('u-1')
  })
})

describe('GET /api/me/notifications/unread-count', () => {
  it('returns the count', async () => {
    hoisted.unreadCount.mockResolvedValue(7)
    const res = await fetch(`${url}/unread-count`)
    const body = (await res.json()) as { count: number }
    expect(body.count).toBe(7)
    expect(hoisted.unreadCount).toHaveBeenCalledWith('u-1')
  })
})

describe('POST /api/me/notifications/:id/read', () => {
  it('passes session userId for ownership-enforced update', async () => {
    hoisted.markRead.mockResolvedValue(true)
    const res = await fetch(`${url}/n-1/read`, { method: 'POST' })
    const body = (await res.json()) as { updated: boolean }

    expect(body.updated).toBe(true)
    expect(hoisted.markRead).toHaveBeenCalledWith('n-1', 'u-1')
  })

  it('returns updated:false when the row was already read or not owned', async () => {
    hoisted.markRead.mockResolvedValue(false)
    const res = await fetch(`${url}/n-x/read`, { method: 'POST' })
    const body = (await res.json()) as { updated: boolean }
    expect(body.updated).toBe(false)
  })
})

describe('POST /api/me/notifications/mark-all-read', () => {
  it('returns the count actually flipped', async () => {
    hoisted.markAllRead.mockResolvedValue(5)
    const res = await fetch(`${url}/mark-all-read`, { method: 'POST' })
    const body = (await res.json()) as { updated: number }
    expect(body.updated).toBe(5)
    expect(hoisted.markAllRead).toHaveBeenCalledWith('u-1')
  })
})
