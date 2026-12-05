/**
 * `/api/workspaces/:wid/mailbox`: the HTTP mapping over the mailbox
 * service.
 *
 * The service is replaced at the module boundary. The permission check is
 * the real one, reading the real matrix, so a tester or reviewer sees the
 * API's own refusal. Pins: who may call what, the status for each outcome,
 * `{ error, message }` on every non-2xx, and no password in any response.
 */
import express, { type Request, type Response, type NextFunction, type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const member = vi.hoisted(() => ({ role: 'admin' as 'admin' | 'tester' | 'reviewer' }))

vi.mock('@server/infrastructure/auth/middleware.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/auth/middleware.js')>(
    '@server/infrastructure/auth/middleware.js',
  )
  return {
    requireWorkspaceMember: (req: Request, _res: Response, next: NextFunction) => {
      const r = req as unknown as Record<string, unknown>
      r.user = { id: 'u-1' }
      r.org = { _id: 'org-1' }
      r.workspace = { _id: 'ws-1', orgId: 'org-1', name: 'QA' }
      r.workspaceId = 'ws-1'
      r.workspaceRole = member.role
      next()
    },
    requireWorkspacePermission: actual.requireWorkspacePermission,
  }
})

const svc = vi.hoisted(() => ({
  getMailbox: vi.fn(),
  connect: vi.fn(),
  update: vi.fn(),
  check: vi.fn(),
  disconnect: vi.fn(),
}))
vi.mock('@server/application/mailboxes/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/application/mailboxes/index.js')>(
    '@server/application/mailboxes/index.js',
  )
  return {
    parseMailboxInput: actual.parseMailboxInput,
    getMailbox: (...a: unknown[]) => svc.getMailbox(...a),
    connect: (...a: unknown[]) => svc.connect(...a),
    update: (...a: unknown[]) => svc.update(...a),
    check: (...a: unknown[]) => svc.check(...a),
    disconnect: (...a: unknown[]) => svc.disconnect(...a),
  }
})

const VIEW = {
  address: 'casey@acme.com',
  host: 'imap.acme.com',
  port: 993,
  secure: true,
  username: 'casey@acme.com',
  hasSecret: true,
}
const BODY = { ...VIEW, password: 'app-password' }
delete (BODY as Record<string, unknown>).hasSecret

// Loaded once, while the file is collected: the real permission check
// pulls in the sign-in stack, which is slow to load the first time.
const { requireWorkspaceMember } = await import('@server/infrastructure/auth/middleware.js')
const { default: router } = await import('../mailboxes.js')

let server: ReturnType<typeof createServer> | null = null
let base = ''

beforeEach(async () => {
  member.role = 'admin'
  for (const f of Object.values(svc)) f.mockReset()
  const app: Express = express()
  app.use(express.json())
  app.use('/api/workspaces/:workspaceId/mailbox', requireWorkspaceMember, router)
  server = createServer(app)
  await new Promise<void>((r) => server!.listen(0, r))
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/workspaces/ws-1/mailbox`
})

afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()))
  server = null
})

const call = (method: string, path = '', body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })

/** Every answer from these handlers that isn't a success. A 403 comes
 * from the shared permission gate in front of them instead, with that
 * gate's own shape; the "who may call it" tests check it. */
async function expectErrorShape(res: globalThis.Response, status: number) {
  expect(res.status).toBe(status)
  const body = (await res.json()) as Record<string, unknown>
  expect(typeof body.error).toBe('string')
  expect(typeof body.message).toBe('string')
  return body
}

describe('who may call it', () => {
  const ROUTES: Array<[string, string]> = [
    ['GET', ''],
    ['POST', ''],
    ['PATCH', ''],
    ['POST', '/check'],
    ['DELETE', ''],
  ]

  for (const role of ['tester', 'reviewer'] as const) {
    it(`refuses every route to a ${role}, and calls nothing`, async () => {
      member.role = role
      for (const [method, path] of ROUTES) {
        const res = await call(method, path, method === 'GET' ? undefined : BODY)
        expect(res.status, `${method} ${path}`).toBe(403)
        const { error } = (await res.json()) as { error: string }
        expect(error).toMatch(new RegExp(`^Workspace role '${role}' cannot perform 'mailboxes\\.(read|write)'$`))
      }
      for (const f of Object.values(svc)) expect(f).not.toHaveBeenCalled()
    })
  }
})

describe('GET', () => {
  it('returns the redacted mailbox, or null when there is none', async () => {
    svc.getMailbox.mockResolvedValueOnce(VIEW).mockResolvedValueOnce(null)
    expect(await (await call('GET')).json()).toEqual({ mailbox: VIEW })
    expect(await (await call('GET')).json()).toEqual({ mailbox: null })
  })
})

describe('POST (connect)', () => {
  it('answers 201 with the redacted mailbox, and never echoes the password', async () => {
    svc.connect.mockResolvedValue({ status: 'saved', mailbox: VIEW })
    const res = await call('POST', '', BODY)
    expect(res.status).toBe(201)
    const text = await res.text()
    expect(text).not.toContain('app-password')
    expect(JSON.parse(text)).toEqual({ mailbox: VIEW })
    expect(svc.connect).toHaveBeenCalledWith('ws-1', BODY)
  })

  it('answers 422 with the code and plain message when sign-in fails', async () => {
    svc.connect.mockResolvedValue({ status: 'refused', reason: 'wrong-password', message: 'The mail server refused…' })
    const body = await expectErrorShape(await call('POST', '', BODY), 422)
    expect(body).toEqual({ error: 'sign-in-failed', reason: 'wrong-password', message: 'The mail server refused…' })
  })

  it('answers 409 when the workspace already has a mailbox', async () => {
    svc.connect.mockResolvedValue({ status: 'exists' })
    await expectErrorShape(await call('POST', '', BODY), 409)
  })

  it('answers 400 with a plain message, without calling the service, for a body without a password', async () => {
    const { password: _omit, ...noPassword } = BODY
    const body = await expectErrorShape(await call('POST', '', noPassword), 400)
    expect(body.message).toBe("Enter the mailbox's password. For Gmail, use an app password.")
    expect(svc.connect).not.toHaveBeenCalled()
  })
})

describe('PATCH (update)', () => {
  it('passes a body without a password through as "keep the saved one"', async () => {
    svc.update.mockResolvedValue({ status: 'saved', mailbox: VIEW })
    const { password: _omit, ...noPassword } = BODY
    const res = await call('PATCH', '', noPassword)
    expect(res.status).toBe(200)
    expect(svc.update).toHaveBeenCalledWith('ws-1', noPassword)
  })

  it('refuses an empty password with 400', async () => {
    const body = await expectErrorShape(await call('PATCH', '', { ...BODY, password: '' }), 400)
    expect(body.message).toBe("The password can't be empty. Leave it out to keep the saved one.")
    expect(svc.update).not.toHaveBeenCalled()
  })

  it('answers 409 with a plain message when someone else changed the mailbox meanwhile', async () => {
    svc.update.mockResolvedValue({ status: 'changed' })
    const body = await expectErrorShape(await call('PATCH', '', BODY), 409)
    expect(body).toEqual({
      error: 'changed',
      message:
        'Someone else changed the test mailbox while these details were being checked. Look at the saved details and try again.',
    })
  })

  it('answers 404 when there is no mailbox, and 422 when sign-in fails', async () => {
    svc.update.mockResolvedValueOnce({ status: 'missing' })
    await expectErrorShape(await call('PATCH', '', BODY), 404)
    svc.update.mockResolvedValueOnce({ status: 'refused', reason: 'timeout', message: 'no answer' })
    await expectErrorShape(await call('PATCH', '', BODY), 422)
  })
})

describe('POST /check', () => {
  it('answers 200 for a sign-in that worked and for one that failed', async () => {
    svc.check.mockResolvedValueOnce({ status: 'checked', ok: true, mailbox: VIEW })
    expect(await (await call('POST', '/check')).json()).toEqual({ ok: true, mailbox: VIEW })
    svc.check.mockResolvedValueOnce({ status: 'checked', ok: false, reason: 'timeout', message: 'no answer', mailbox: VIEW })
    const res = await call('POST', '/check')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: false, reason: 'timeout', message: 'no answer', mailbox: VIEW })
  })

  it('answers 404 when there is no mailbox', async () => {
    svc.check.mockResolvedValue({ status: 'missing' })
    await expectErrorShape(await call('POST', '/check'), 404)
  })
})

describe('DELETE', () => {
  it('disconnects, or answers 404 when there was nothing to disconnect', async () => {
    svc.disconnect.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect((await call('DELETE')).status).toBe(200)
    await expectErrorShape(await call('DELETE'), 404)
  })
})

describe('a failure below the routes', () => {
  it('answers 500 with a plain message and nothing from the error', async () => {
    svc.getMailbox.mockRejectedValue(new Error('connect ECONNREFUSED imap.secret-host.internal'))
    const res = await call('GET')
    const text = await res.text()
    expect(res.status).toBe(500)
    expect(text).not.toContain('secret-host')
    expect(JSON.parse(text)).toEqual({ error: 'internal', message: "Couldn't load the test mailbox. Try again." })
  })
})
