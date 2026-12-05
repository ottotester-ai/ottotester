/**
 * A request signed in with a coding agent's token (ADR 0042): the sign-in
 * step marks it, takes Global Admin off the session, and moves the token's
 * expiry forward. Both admin gates then refuse it, header or not.
 *
 * Better Auth's session lookup and the `apikeys` collection are stand-ins,
 * so this pins what the middleware does with what they return.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import type { Request, Response } from 'express'

const TOKEN = 'otto_pat_agentTokenForTests'
const state = vi.hoisted(() => ({
  apiKeyDoc: null as Record<string, unknown> | null,
  lookupFails: false,
  updates: [] as Array<{ filter: unknown; update: unknown }>,
}))

vi.mock('../betterAuth.js', () => ({
  getAuth: () => ({
    api: {
      getSession: async () => ({
        user: { id: 'user-1', email: 'casey@example.com', isSuperadmin: true },
        session: { token: TOKEN },
      }),
    },
  }),
}))

vi.mock('mongoose', async () => {
  const actual = await vi.importActual<typeof import('mongoose')>('mongoose')
  const collection = () => ({
    findOne: async (filter: { key?: string }) => {
      if (state.lookupFails) throw new Error('database unavailable')
      return filter.key === createHash('sha256').update(TOKEN).digest('base64url') ? state.apiKeyDoc : null
    },
    updateOne: async (filter: unknown, update: unknown) => {
      state.updates.push({ filter, update })
      return { matchedCount: 1 }
    },
  })
  return { ...actual, default: { ...actual.default, connection: { db: { collection } } } }
})

vi.mock('@server/domain/superadminGrants/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/superadminGrants/index.js')>(
    '@server/domain/superadminGrants/index.js',
  )
  return { ...actual, isSuperadminUser: async () => true }
})

const { requireSession, requireSuperadmin, requireOperatorCapability } = await import('../middleware.js')

function makeReq(headers: Record<string, string> = {}): Request {
  return { headers: { authorization: `Bearer ${TOKEN}`, ...headers }, method: 'GET', path: '/x' } as unknown as Request
}

function makeRes() {
  return {
    statusCode: 200,
    body: undefined as unknown,
    status(n: number) {
      this.statusCode = n
      return this
    },
    json(b: unknown) {
      this.body = b
      return this
    },
  }
}

const agentDoc = (expiresAt: Date) => ({
  _id: 'key-1',
  expiresAt,
  metadata: JSON.stringify({ source: 'coding-agent', agentName: 'Claude Code', workspaceIds: [] }),
})

beforeEach(() => {
  state.lookupFails = false
  state.updates = []
  state.apiKeyDoc = agentDoc(new Date(Date.now() + 10 * 24 * 60 * 60 * 1000))
})

describe('signing in with a coding agent token', () => {
  it('marks the request, takes Global Admin off the session, and moves the expiry 90 days out', async () => {
    const req = makeReq()
    let next = false
    await requireSession(req, makeRes() as unknown as Response, () => {
      next = true
    })
    expect(next).toBe(true)
    expect(req._apiKeyAgent).toBe(true)
    expect(req.user?.isSuperadmin).toBe(false)
    expect(state.updates).toHaveLength(1)
    const moved = (state.updates[0].update as { $set: { expiresAt: Date } }).$set.expiresAt
    expect(moved.getTime()).toBeGreaterThan(Date.now() + 89 * 24 * 60 * 60 * 1000)
  })

  it("refuses the request when the token's settings can't be read, rather than dropping its limits", async () => {
    state.lookupFails = true
    const res = makeRes()
    let next = false
    await requireSession(makeReq(), res as unknown as Response, () => {
      next = true
    })
    expect(next).toBe(false)
    expect(res.statusCode).toBe(401)
  })

  it('does not write when the expiry moved within the last day', async () => {
    state.apiKeyDoc = agentDoc(new Date(Date.now() + 90 * 24 * 60 * 60 * 1000 - 60_000))
    await requireSession(makeReq(), makeRes() as unknown as Response, () => {})
    expect(state.updates).toHaveLength(0)
  })

  it('leaves an ordinary token as it was', async () => {
    state.apiKeyDoc = { _id: 'key-2', expiresAt: new Date(Date.now() + 1000), metadata: { workspaceIds: [] } }
    const req = makeReq()
    await requireSession(req, makeRes() as unknown as Response, () => {})
    expect(req._apiKeyAgent).toBeUndefined()
    expect(req.user?.isSuperadmin).toBe(true)
    expect(state.updates).toHaveLength(0)
  })

  it('is refused by the superadmin gate, even with the admin-mode header', async () => {
    const res = makeRes()
    let next = false
    await requireSuperadmin(makeReq({ 'x-superadmin-mode': 'on' }), res as unknown as Response, () => {
      next = true
    })
    expect(next).toBe(false)
    expect(res.statusCode).toBe(403)
    expect(res.body).toEqual({ error: 'Coding agents never get Global Admin.' })
  })

  it('is refused by the operator gate, even with the admin-mode header', async () => {
    const res = makeRes()
    let next = false
    await requireOperatorCapability(makeReq({ 'x-superadmin-mode': 'on' }), res as unknown as Response, () => {
      next = true
    })
    expect(next).toBe(false)
    expect(res.statusCode).toBe(403)
  })
})
