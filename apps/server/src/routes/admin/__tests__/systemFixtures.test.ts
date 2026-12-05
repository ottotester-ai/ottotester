/**
 * /api/admin/system-fixtures route integration. Mocks
 * fixtureRepo + auth at module boundaries; exercises the request
 * shape, the superadmin-gate behavior, and the contract pin that
 * separates the admin response from the public catalog (specTemplate
 * present here, absent from the public `/api/system-fixtures` list).
 *
 * The auth gate is verified by swapping the mock for requireSuperadmin
 * to a 403 rejecter and re-mounting the router — same pattern other
 * admin route tests use to exercise both the allow and deny branches
 * without re-engineering the real middleware.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express, type Request, type Response, type NextFunction } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  findById: vi.fn<(...a: unknown[]) => unknown>(),
  // `superadminAllowed` flips between true (passthrough, authenticated)
  // and false (403) for the gate test. Default is true; the gate test
  // toggles it inside the test body BEFORE startServer to exercise the
  // deny branch without touching real auth.
  superadminAllowed: { current: true as boolean },
}))

vi.mock('@server/domain/systemFixtures/fixtureRepository.js', () => ({
  findById: (...a: unknown[]) => hoisted.findById(...a),
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = (req: Request, _res: Response, next: NextFunction) => {
    ;(req as unknown as { user: { id: string; email: string } }).user = {
      id: 'admin-1', email: 'admin@example.com',
    }
    next()
  }
  const superadminGate = (req: Request, res: Response, next: NextFunction) => {
    if (!hoisted.superadminAllowed.current) {
      res.status(403).json({ error: 'Superadmin access required' })
      return
    }
    ;(req as unknown as { user: { id: string; email: string } }).user = {
      id: 'admin-1', email: 'admin@example.com',
    }
    next()
  }
  return {
    requireSession: passthrough,
    requireSuperadmin: superadminGate,
  }
})

let server: ReturnType<typeof createServer> | null = null
let url = ''

async function startServer(): Promise<void> {
  const mod = await import('@server/routes/admin/systemFixtures.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/admin/system-fixtures', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/admin/system-fixtures`
}

async function stopServer(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
}

const SAMPLE_FIXTURE = {
  _id: 'loginGov',
  name: 'Login.gov',
  description: 'Login.gov OIDC IdP',
  urlPatterns: ['login.gov', 'identitysandbox.gov'],
  // specTemplate is the load-bearing field: it's omitted by the
  // public `GET /api/system-fixtures` list endpoint and must be
  // present on the admin response.
  specTemplate: "import { test } from '@playwright/test'\ntest('seed {{ROLE}} fixture', async () => {})",
  requiredFields: ['USERNAME', 'PASSWORD', 'TOTP_SECRET'],
  version: 3,
  lockoutSignals: { domPattern: 'too many attempts', statusCodes: [429] },
  createdAt: new Date(),
  updatedAt: new Date(),
}

beforeEach(async () => {
  hoisted.findById.mockReset()
  hoisted.superadminAllowed.current = true
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

describe('GET /:id', () => {
  it('returns the full fixture including specTemplate (the field the public catalog omits)', async () => {
    hoisted.findById.mockResolvedValueOnce(SAMPLE_FIXTURE)
    const res = await fetch(`${url}/loginGov`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.id).toBe('loginGov')
    expect(body.name).toBe('Login.gov')
    expect(body.version).toBe(3)
    expect(body.urlPatterns).toEqual(['login.gov', 'identitysandbox.gov'])
    expect(body.requiredFields).toEqual(['USERNAME', 'PASSWORD', 'TOTP_SECRET'])
    expect(body.lockoutSignals).toEqual({ domPattern: 'too many attempts', statusCodes: [429] })
    // The whole point of this admin endpoint vs the public catalog:
    // specTemplate is returned here, the public list strips it.
    expect(body.specTemplate).toContain("test('seed {{ROLE}} fixture'")
    // Confirm the repo lookup keyed by the id from the path.
    expect(hoisted.findById).toHaveBeenCalledWith('loginGov')
  })

  it('returns 404 when the fixture is missing', async () => {
    hoisted.findById.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/missing`)
    expect(res.status).toBe(404)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/not found/i)
  })

  it('returns 500 when the repo throws (with a generic message; details stay in server logs)', async () => {
    hoisted.findById.mockRejectedValueOnce(new Error('mongo blew up'))
    // Silence the console.error the route emits on a 500 so the
    // test output stays clean — the error path itself is what we're
    // exercising.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await fetch(`${url}/loginGov`)
      expect(res.status).toBe(500)
    } finally {
      spy.mockRestore()
    }
  })

  it('is gated by requireSuperadmin — non-superadmin gets 403', async () => {
    // Flip the gate BEFORE startServer so the deny middleware is the
    // one bound into the router. `vi.resetModules()` inside beforeEach
    // ensures the route re-imports the (now-deny) middleware mock.
    await stopServer()
    hoisted.superadminAllowed.current = false
    vi.resetModules()
    await startServer()

    const res = await fetch(`${url}/loginGov`)
    expect(res.status).toBe(403)
    // The repo must NOT have been consulted — the gate short-circuits
    // before the handler runs.
    expect(hoisted.findById).not.toHaveBeenCalled()
  })
})
