/**
 * `/api/workspaces/:wid/ci-integrations` CRUD.
 *
 * Mocks the repo at the module boundary + the workspace-permission
 * middleware (passthrough). Asserts on validation + secret redaction
 * + unique-(workspace, provider) collision response.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  listByWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  findOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  findOneByWorkspaceAndProvider: vi.fn<(...a: unknown[]) => unknown>(),
  create: vi.fn<(...a: unknown[]) => unknown>(),
  updateOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  deleteOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  rotateSecret: vi.fn<(...a: unknown[]) => unknown>(),
  generateSecret: vi.fn<() => string>(),
  disconnectAppSignIn: vi.fn<(...a: unknown[]) => unknown>(),
}))

vi.mock('@server/domain/ci/integrations/index.js', () => ({
  listByWorkspace: (...a: unknown[]) => hoisted.listByWorkspace(...a),
  findOneByIdInWorkspace: (...a: unknown[]) => hoisted.findOneByIdInWorkspace(...a),
  findOneByWorkspaceAndProvider: (...a: unknown[]) => hoisted.findOneByWorkspaceAndProvider(...a),
  create: (...a: unknown[]) => hoisted.create(...a),
  updateOneByIdInWorkspace: (...a: unknown[]) => hoisted.updateOneByIdInWorkspace(...a),
  deleteOneByIdInWorkspace: (...a: unknown[]) => hoisted.deleteOneByIdInWorkspace(...a),
  rotateSecret: (...a: unknown[]) => hoisted.rotateSecret(...a),
  generateSecret: () => hoisted.generateSecret(),
  decryptCiIntegrationSecret: vi.fn(),
}))

vi.mock('@server/application/issueTracking/index.js', () => ({
  disconnectAppSignIn: (...a: unknown[]) => hoisted.disconnectAppSignIn(...a),
}))

vi.mock('@server/db/models/CiIntegration.js', () => ({
  CI_INTEGRATION_PROVIDERS: ['webhook', 'github', 'gitlab', 'azureDevops'],
  decryptCiIntegrationSecret: vi.fn(),
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  // Passes every gate; the role is read from a header, Admin when absent, for
  // the checks the route makes itself.
  const passthrough = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    ;(req as unknown as { workspaceRole: string }).workspaceRole = req.header('x-test-role') ?? 'admin'
    next()
  }
  return { requireWorkspacePermission: passthrough }
})

let server: ReturnType<typeof createServer> | null = null
let url = ''

async function startServer(): Promise<void> {
  const mod = await import('@server/routes/ciIntegrations.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/workspaces/:workspaceId/ci-integrations', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/workspaces/ws-1/ci-integrations`
}

async function stopServer(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
}

beforeEach(async () => {
  for (const k of Object.keys(hoisted) as Array<keyof typeof hoisted>) {
    hoisted[k].mockReset()
  }
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

describe('GET /api/workspaces/:wid/ci-integrations', () => {
  it('lists integrations with secret redacted', async () => {
    hoisted.listByWorkspace.mockResolvedValueOnce([
      { _id: 'i-1', workspaceId: 'ws-1', provider: 'webhook',
        callbackUrl: 'https://x/y', secret: 'enc:v1:abc', createdAt: new Date() },
    ])
    const res = await fetch(url)
    expect(res.status).toBe(200)
    const body = await res.json() as Array<Record<string, unknown>>
    expect(body[0]).toMatchObject({ id: 'i-1', provider: 'webhook', secretSet: true })
    expect(body[0]).not.toHaveProperty('secret')
  })
})

describe('POST /api/workspaces/:wid/ci-integrations', () => {
  it('400s when provider is missing', async () => {
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callbackUrl: 'https://x/y', secret: 'k' }),
    })
    expect(res.status).toBe(400)
  })

  it('400s when callbackUrl is invalid (file://)', async () => {
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'webhook', callbackUrl: 'file:///etc/passwd', secret: 'k' }),
    })
    expect(res.status).toBe(400)
  })

  it('auto-generates a secret when omitted on create and returns it ONCE (revealed)', async () => {
    hoisted.findOneByWorkspaceAndProvider.mockResolvedValueOnce(null)
    hoisted.generateSecret.mockReturnValueOnce('AUTO-GENERATED-SECRET')
    hoisted.create.mockImplementationOnce(async (input: unknown) => ({
      _id: 'i-auto', workspaceId: 'ws-1', provider: 'webhook',
      callbackUrl: 'https://x/y',
      secret: 'enc:v1:fake-from-setter',  // schema setter encrypted
      createdAt: new Date(),
    }))
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'webhook', callbackUrl: 'https://x/y' }),
    })
    expect(res.status).toBe(201)
    const body = await res.json() as Record<string, unknown>
    expect(body.secret).toBe('AUTO-GENERATED-SECRET')
    expect(body.secretRevealedOnce).toBe(true)
    expect(body.secretSet).toBe(true)
    // generateSecret was called once + the plaintext got passed through to create
    expect(hoisted.generateSecret).toHaveBeenCalledTimes(1)
    const createArg = hoisted.create.mock.calls[0][0] as Record<string, unknown>
    expect(createArg.secret).toBe('AUTO-GENERATED-SECRET')
  })

  it('does NOT return the plaintext when caller supplied the secret', async () => {
    hoisted.findOneByWorkspaceAndProvider.mockResolvedValueOnce(null)
    hoisted.create.mockResolvedValueOnce({
      _id: 'i-supplied', workspaceId: 'ws-1', provider: 'webhook',
      callbackUrl: 'https://x/y', secret: 'enc:v1:fake', createdAt: new Date(),
    })
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'webhook', callbackUrl: 'https://x/y', secret: 'caller-secret' }),
    })
    expect(res.status).toBe(201)
    const body = await res.json() as Record<string, unknown>
    expect(body).not.toHaveProperty('secret')
    expect(body).not.toHaveProperty('secretRevealedOnce')
    expect(body.secretSet).toBe(true)
    // generateSecret NOT called when caller supplied
    expect(hoisted.generateSecret).not.toHaveBeenCalled()
  })

  it('409s when an integration already exists for the (workspace, provider) pair', async () => {
    hoisted.findOneByWorkspaceAndProvider.mockResolvedValueOnce({ _id: 'i-existing', provider: 'webhook' })
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'webhook', callbackUrl: 'https://x/y', secret: 'k' }),
    })
    expect(res.status).toBe(409)
    expect(hoisted.create).not.toHaveBeenCalled()
  })

  it('201s on success and redacts the secret in the response', async () => {
    hoisted.findOneByWorkspaceAndProvider.mockResolvedValueOnce(null)
    hoisted.create.mockResolvedValueOnce({
      _id: 'i-new', workspaceId: 'ws-1', provider: 'webhook',
      callbackUrl: 'https://x/y', secret: 'enc:v1:xyz', createdAt: new Date(),
    })
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'webhook', callbackUrl: 'https://x/y', secret: 'k' }),
    })
    expect(res.status).toBe(201)
    const body = await res.json() as Record<string, unknown>
    expect(body).toMatchObject({ id: 'i-new', provider: 'webhook', secretSet: true })
    expect(body).not.toHaveProperty('secret')
  })
})

describe('PUT /api/workspaces/:wid/ci-integrations/:id', () => {
  it('400s when provider is in the update body', async () => {
    const res = await fetch(`${url}/i-1`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'github' }),
    })
    expect(res.status).toBe(400)
  })

  it('404s when the integration is not found', async () => {
    hoisted.updateOneByIdInWorkspace.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/i-missing`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callbackUrl: 'https://x/y' }),
    })
    expect(res.status).toBe(404)
  })

  it('200s on update with redacted secret view', async () => {
    hoisted.updateOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 'i-1', workspaceId: 'ws-1', provider: 'webhook',
      callbackUrl: 'https://x/new', secret: 'enc:v1:zzz', createdAt: new Date(),
    })
    const res = await fetch(`${url}/i-1`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callbackUrl: 'https://x/new' }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body.callbackUrl).toBe('https://x/new')
    expect(body).not.toHaveProperty('secret')
  })
})

describe('POST /api/workspaces/:wid/ci-integrations/:id/rotate-secret', () => {
  it('returns the new plaintext secret + invokes the repo rotation', async () => {
    hoisted.rotateSecret.mockResolvedValueOnce({
      doc: {
        _id: 'i-1', workspaceId: 'ws-1', provider: 'webhook',
        callbackUrl: 'https://x/y', secret: 'enc:v1:new', createdAt: new Date(),
      },
      plaintextSecret: 'FRESHLY-ROTATED-SECRET',
    })
    const res = await fetch(`${url}/i-1/rotate-secret`, { method: 'POST' })
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body.secret).toBe('FRESHLY-ROTATED-SECRET')
    expect(body.secretRevealedOnce).toBe(true)
    expect(body.secretSet).toBe(true)
    expect(hoisted.rotateSecret).toHaveBeenCalledWith('i-1', 'ws-1')
  })

  it('404s when the integration is not found', async () => {
    hoisted.rotateSecret.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/i-missing/rotate-secret`, { method: 'POST' })
    expect(res.status).toBe(404)
  })
})

describe('DELETE /api/workspaces/:wid/ci-integrations/github', () => {
  it('removes the App-signed trackers, then the install record', async () => {
    const order: string[] = []
    hoisted.disconnectAppSignIn.mockImplementation(async () => { order.push('trackers'); return { status: 'removed', removed: 1 } })
    hoisted.findOneByWorkspaceAndProvider.mockResolvedValue({ _id: 'gh-1', provider: 'github' })
    hoisted.deleteOneByIdInWorkspace.mockImplementation(async () => { order.push('install'); return true })
    const res = await fetch(`${url}/github`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, trackersRemoved: 1, installRemoved: true })
    expect(hoisted.disconnectAppSignIn).toHaveBeenCalledWith('ws-1', 'workspace-github-app')
    expect(hoisted.findOneByWorkspaceAndProvider).toHaveBeenCalledWith('ws-1', 'github')
    expect(hoisted.deleteOneByIdInWorkspace).toHaveBeenCalledWith('gh-1', 'ws-1')
    expect(order).toEqual(['trackers', 'install'])
  })

  it('succeeds with nothing left to remove', async () => {
    hoisted.disconnectAppSignIn.mockResolvedValue({ status: 'removed', removed: 0 })
    hoisted.findOneByWorkspaceAndProvider.mockResolvedValue(null)
    const res = await fetch(`${url}/github`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, trackersRemoved: 0, installRemoved: false })
    expect(hoisted.deleteOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('keeps the install when the trackers step fails, so a retry starts over', async () => {
    hoisted.disconnectAppSignIn.mockRejectedValue(new Error('db down'))
    const res = await fetch(`${url}/github`, { method: 'DELETE' })
    expect(res.status).toBe(500)
    expect(hoisted.deleteOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('409s while an app imports issues through a tracker the App signs in, removing nothing', async () => {
    const message = "Can't disconnect GitHub Issues: Demo Shop and Docs Site import issues from it. Pick another source for those apps first."
    hoisted.disconnectAppSignIn.mockResolvedValue({ status: 'inUse', message, apps: ['Demo Shop', 'Docs Site'] })
    hoisted.findOneByWorkspaceAndProvider.mockResolvedValue({ _id: 'gh-1', provider: 'github' })
    const res = await fetch(`${url}/github`, { method: 'DELETE' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: message, apps: ['Demo Shop', 'Docs Site'] })
    expect(hoisted.deleteOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('is not read as an integration id', async () => {
    hoisted.disconnectAppSignIn.mockResolvedValue({ status: 'removed', removed: 0 })
    hoisted.findOneByWorkspaceAndProvider.mockResolvedValue(null)
    await fetch(`${url}/github`, { method: 'DELETE' })
    expect(hoisted.deleteOneByIdInWorkspace).not.toHaveBeenCalledWith('github', 'ws-1')
  })
})

describe('DELETE /api/workspaces/:wid/ci-integrations/:id', () => {
  it('200s when deletion succeeds', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'i-1', provider: 'webhook' })
    hoisted.deleteOneByIdInWorkspace.mockResolvedValueOnce(true)
    const res = await fetch(`${url}/i-1`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(hoisted.disconnectAppSignIn).not.toHaveBeenCalled()
  })

  it('404s when the integration does not exist', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/i-missing`, { method: 'DELETE' })
    expect(res.status).toBe(404)
    expect(hoisted.deleteOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('takes the GitHub disconnect path for the GitHub App install: its trackers first, then the install', async () => {
    const order: string[] = []
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'gh-1', provider: 'github' })
    hoisted.disconnectAppSignIn.mockImplementation(async () => { order.push('trackers'); return { status: 'removed', removed: 1 } })
    hoisted.deleteOneByIdInWorkspace.mockImplementation(async () => { order.push('install'); return true })
    const res = await fetch(`${url}/gh-1`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(hoisted.disconnectAppSignIn).toHaveBeenCalledWith('ws-1', 'workspace-github-app')
    expect(hoisted.deleteOneByIdInWorkspace).toHaveBeenCalledWith('gh-1', 'ws-1')
    expect(order).toEqual(['trackers', 'install'])
  })

  it('refuses the GitHub App install with 409 while an app uses a tracker it signs in, keeping it', async () => {
    const message = "Can't disconnect GitHub Issues: Demo Shop imports issues from it. Pick another source for that app first."
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'gh-1', provider: 'github' })
    hoisted.disconnectAppSignIn.mockResolvedValue({ status: 'inUse', message, apps: ['Demo Shop'] })
    const res = await fetch(`${url}/gh-1`, { method: 'DELETE' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: message, apps: ['Demo Shop'] })
    expect(hoisted.deleteOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('403s the GitHub App install for a role without the tracker permission, removing nothing', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'gh-1', provider: 'github' })
    const res = await fetch(`${url}/gh-1`, { method: 'DELETE', headers: { 'x-test-role': 'tester' } })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ action: 'issueTrackers.write' })
    expect(hoisted.disconnectAppSignIn).not.toHaveBeenCalled()
    expect(hoisted.deleteOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('still deletes another provider for that role: only the GitHub path removes trackers', async () => {
    hoisted.findOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'i-1', provider: 'webhook' })
    hoisted.deleteOneByIdInWorkspace.mockResolvedValueOnce(true)
    const res = await fetch(`${url}/i-1`, { method: 'DELETE', headers: { 'x-test-role': 'tester' } })
    expect(res.status).toBe(200)
  })
})
