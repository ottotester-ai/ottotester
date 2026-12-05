/**
 * `/api/workspaces/:wid/issue-trackers` connect + discovery routes.
 *
 * Mocks the domain repo + the application service at the module boundary
 * and the workspace-permission middleware (passthrough). Asserts the HTTP
 * mapping: redaction on reads, the connect outcome → status-code table
 * (201 / 409 / 422 / 400), 404s, and the discovery 404-vs-502 split.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const repo = vi.hoisted(() => ({
  listByWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  findOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  deleteOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
}))

const svc = vi.hoisted(() => ({
  listProviders: vi.fn<(...a: unknown[]) => unknown>(),
  connect: vi.fn<(...a: unknown[]) => unknown>(),
  revalidate: vi.fn<(...a: unknown[]) => unknown>(),
  updateCredentials: vi.fn<(...a: unknown[]) => unknown>(),
  switchToApp: vi.fn<(...a: unknown[]) => unknown>(),
  listProjects: vi.fn<(...a: unknown[]) => unknown>(),
  listProjectIssueTypes: vi.fn<(...a: unknown[]) => unknown>(),
  listProjectFields: vi.fn<(...a: unknown[]) => unknown>(),
  disconnectConnection: vi.fn<(...a: unknown[]) => unknown>(),
}))

vi.mock('@server/domain/issueTrackers/index.js', () => ({
  listByWorkspace: (...a: unknown[]) => repo.listByWorkspace(...a),
  findOneByIdInWorkspace: (...a: unknown[]) => repo.findOneByIdInWorkspace(...a),
  deleteOneByIdInWorkspace: (...a: unknown[]) => repo.deleteOneByIdInWorkspace(...a),
  // Redacted view: never the secret — just enough for the assertions.
  toRedactedView: (d: { _id: string; provider: string }) => ({
    id: d._id,
    provider: d.provider,
    hasSecret: true,
  }),
}))

vi.mock('@server/application/issueTracking/index.js', () => ({
  listProviders: (...a: unknown[]) => svc.listProviders(...a),
  connect: (...a: unknown[]) => svc.connect(...a),
  revalidate: (...a: unknown[]) => svc.revalidate(...a),
  updateCredentials: (...a: unknown[]) => svc.updateCredentials(...a),
  switchToApp: (...a: unknown[]) => svc.switchToApp(...a),
  disconnectConnection: (...a: unknown[]) => svc.disconnectConnection(...a),
  listProjects: (...a: unknown[]) => svc.listProjects(...a),
  listProjectIssueTypes: (...a: unknown[]) => svc.listProjectIssueTypes(...a),
  listProjectFields: (...a: unknown[]) => svc.listProjectFields(...a),
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  // Passes everyone, except a request carrying `x-no-permissions`, which
  // stands in for a member without any tracker permission.
  const passthrough = () => (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.headers['x-no-permissions']) return res.status(403).json({ error: 'forbidden' })
    ;(req as unknown as { workspaceId: string }).workspaceId = 'ws-1'
    next()
  }
  return { requireWorkspacePermission: passthrough }
})

let server: ReturnType<typeof createServer> | null = null
let url = ''

async function startServer(): Promise<void> {
  const mod = await import('@server/routes/issueTrackers.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/workspaces/:workspaceId/issue-trackers', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/workspaces/ws-1/issue-trackers`
}

async function stopServer(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
}

const json = (method: string, body?: unknown) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
})

beforeEach(async () => {
  for (const k of Object.keys(repo) as Array<keyof typeof repo>) repo[k].mockReset()
  for (const k of Object.keys(svc) as Array<keyof typeof svc>) svc[k].mockReset()
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

describe('GET /providers', () => {
  it('returns the inbound provider descriptors', async () => {
    svc.listProviders.mockReturnValueOnce([{ provider: 'jira', capabilities: { inboundIssues: true } }])
    const res = await fetch(`${url}/providers`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Array<Record<string, unknown>>
    expect(body[0]).toMatchObject({ provider: 'jira' })
  })

  it('is readable by a member without tracker permissions, unlike the connections', async () => {
    svc.listProviders.mockReturnValueOnce([{ provider: 'jira' }])
    const headers = { 'x-no-permissions': '1' }
    expect((await fetch(`${url}/providers`, { headers })).status).toBe(200)
    expect((await fetch(`${url}/`, { headers })).status).toBe(403)
  })
})

describe('GET / (list)', () => {
  it('lists connections redacted (no secret)', async () => {
    repo.listByWorkspace.mockResolvedValueOnce([{ _id: 'c-1', provider: 'jira', secret: 'enc:v1:x' }])
    const res = await fetch(url)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Array<Record<string, unknown>>
    expect(body[0]).toMatchObject({ id: 'c-1', provider: 'jira', hasSecret: true })
    expect(body[0]).not.toHaveProperty('secret')
  })
})

describe('GET /:id', () => {
  it('404s when missing', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce(null)
    expect((await fetch(`${url}/c-x`)).status).toBe(404)
  })
  it('200s redacted when found', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'c-1', provider: 'jira' })
    const res = await fetch(`${url}/c-1`)
    expect(res.status).toBe(200)
    expect((await res.json())).toMatchObject({ id: 'c-1', provider: 'jira' })
  })
})

describe('POST / (connect)', () => {
  it('400s when provider is missing', async () => {
    const res = await fetch(url, json('POST', { credentials: { baseUrl: 'x' } }))
    expect(res.status).toBe(400)
    expect(svc.connect).not.toHaveBeenCalled()
  })

  it('400s when credentials is not an object of strings', async () => {
    const res = await fetch(url, json('POST', { provider: 'jira', credentials: { token: 123 } }))
    expect(res.status).toBe(400)
  })

  it('201s and returns the redacted connection on success', async () => {
    svc.connect.mockResolvedValueOnce({ status: 'created', connection: { id: 'c-1', provider: 'jira', hasSecret: true } })
    const res = await fetch(url, json('POST', {
      provider: 'jira',
      credentials: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', token: 't' },
    }))
    expect(res.status).toBe(201)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({ id: 'c-1', hasSecret: true })
    expect(body).not.toHaveProperty('secret')
  })

  it('409s when a connection already exists', async () => {
    svc.connect.mockResolvedValueOnce({ status: 'exists' })
    const res = await fetch(url, json('POST', { provider: 'jira', credentials: { token: 't' } }))
    expect(res.status).toBe(409)
  })

  it('422s with the typed reason when validation fails (not persisted)', async () => {
    svc.connect.mockResolvedValueOnce({
      status: 'invalid',
      validation: { ok: false, reason: 'invalid_credentials', message: 'Jira rejected the email or API token.' },
    })
    const res = await fetch(url, json('POST', { provider: 'jira', credentials: { token: 'bad' } }))
    expect(res.status).toBe(422)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({ ok: false, reason: 'invalid_credentials' })
  })

  it('400s for an unsupported provider', async () => {
    svc.connect.mockResolvedValueOnce({ status: 'unsupported', message: 'Unsupported issue-tracker provider: bogus' })
    const res = await fetch(url, json('POST', { provider: 'bogus', credentials: { token: 't' } }))
    expect(res.status).toBe(400)
  })

  it('passes the chosen sign-in through, and refuses one it does not know', async () => {
    svc.connect.mockResolvedValueOnce({ status: 'created', connection: { id: 'c-9', provider: 'github', hasSecret: true } })
    const ok = await fetch(url, json('POST', { provider: 'github', signIn: 'token', credentials: { token: 'ghp_x' } }))
    expect(ok.status).toBe(201)
    expect(svc.connect).toHaveBeenCalledWith('ws-1', 'github', { token: 'ghp_x' }, 'token')
    const bad = await fetch(url, json('POST', { provider: 'github', signIn: 'password', credentials: {} }))
    expect(bad.status).toBe(400)
    expect(svc.connect).toHaveBeenCalledTimes(1)
  })

  it('400s when the service refuses fields the sign-in does not take', async () => {
    svc.connect.mockResolvedValueOnce({ status: 'unsupported', message: 'Unexpected credential fields: installationId' })
    const res = await fetch(url, json('POST', { provider: 'github', signIn: 'token', credentials: { token: 't', installationId: '9' } }))
    expect(res.status).toBe(400)
  })
})

describe('POST /:id/sign-in', () => {
  it('moves a connection to the app install', async () => {
    svc.switchToApp.mockResolvedValueOnce({ status: 'updated', connection: { id: 'c-9', provider: 'github', hasSecret: false, signIn: 'app' } })
    const res = await fetch(`${url}/c-9/sign-in`, json('POST', { signIn: 'app' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ signIn: 'app', hasSecret: false })
    expect(svc.switchToApp).toHaveBeenCalledWith('c-9', 'ws-1')
  })

  it('maps a missing connection, a refused install, and an unknown move', async () => {
    svc.switchToApp.mockResolvedValueOnce(null)
    expect((await fetch(`${url}/c-x/sign-in`, json('POST', { signIn: 'app' }))).status).toBe(404)
    svc.switchToApp.mockResolvedValueOnce({ status: 'invalid', validation: { ok: false, reason: 'not_installed', message: 'x' } })
    expect((await fetch(`${url}/c-9/sign-in`, json('POST', { signIn: 'app' }))).status).toBe(422)
    expect((await fetch(`${url}/c-9/sign-in`, json('POST', { signIn: 'token' }))).status).toBe(400)
    svc.switchToApp.mockResolvedValueOnce({ status: 'conflict', message: 'changed' })
    const conflict = await fetch(`${url}/c-9/sign-in`, json('POST', { signIn: 'app' }))
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toEqual({ error: 'changed' })
    expect(svc.switchToApp).toHaveBeenCalledTimes(3)
  })
})

describe('POST /:id/validate', () => {
  it('404s when the connection is missing', async () => {
    svc.revalidate.mockResolvedValueOnce(null)
    expect((await fetch(`${url}/c-x/validate`, json('POST'))).status).toBe(404)
  })
  it('200s with the typed result when present', async () => {
    svc.revalidate.mockResolvedValueOnce({ ok: true })
    const res = await fetch(`${url}/c-1/validate`, json('POST'))
    expect(res.status).toBe(200)
    expect((await res.json())).toMatchObject({ ok: true })
  })
})

describe('PATCH /:id', () => {
  it('400s when credentials is missing/invalid', async () => {
    expect((await fetch(`${url}/c-1`, json('PATCH', {}))).status).toBe(400)
  })
  it('404s when the connection is missing', async () => {
    svc.updateCredentials.mockResolvedValueOnce(null)
    expect((await fetch(`${url}/c-x`, json('PATCH', { credentials: { token: 't' } }))).status).toBe(404)
  })
  it('422s when the new credentials fail validation', async () => {
    svc.updateCredentials.mockResolvedValueOnce({
      status: 'invalid',
      validation: { ok: false, reason: 'unreachable', message: "Couldn't reach https://x." },
    })
    const res = await fetch(`${url}/c-1`, json('PATCH', { credentials: { baseUrl: 'https://x' } }))
    expect(res.status).toBe(422)
  })
  it('200s with the redacted connection on success', async () => {
    svc.updateCredentials.mockResolvedValueOnce({ status: 'updated', connection: { id: 'c-1', provider: 'jira', hasSecret: true } })
    const res = await fetch(`${url}/c-1`, json('PATCH', { credentials: { token: 'new' } }))
    expect(res.status).toBe(200)
    expect((await res.json())).toMatchObject({ id: 'c-1', hasSecret: true })
  })
})

describe('DELETE /:id', () => {
  it('200s when deleted, through the check that no app uses it', async () => {
    svc.disconnectConnection.mockResolvedValueOnce({ status: 'deleted' })
    expect((await fetch(`${url}/c-1`, json('DELETE'))).status).toBe(200)
    expect(svc.disconnectConnection).toHaveBeenCalledWith('c-1', 'ws-1')
    expect(repo.deleteOneByIdInWorkspace).not.toHaveBeenCalled()
  })
  it('404s when not found', async () => {
    svc.disconnectConnection.mockResolvedValueOnce({ status: 'notFound' })
    expect((await fetch(`${url}/c-x`, json('DELETE'))).status).toBe(404)
  })
  it('409s while an app uses it, with the message and the app names', async () => {
    const message = "Can't disconnect Jira: Demo Shop imports issues from it. Pick another source for that app first."
    svc.disconnectConnection.mockResolvedValueOnce({ status: 'inUse', message, apps: ['Demo Shop'] })
    const res = await fetch(`${url}/c-1`, json('DELETE'))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: message, apps: ['Demo Shop'] })
  })
})

describe('GET /:id/projects (discovery)', () => {
  it('200s with the project list', async () => {
    svc.listProjects.mockResolvedValueOnce([{ id: '1', key: 'OTS', name: 'Demo' }])
    const res = await fetch(`${url}/c-1/projects`)
    expect(res.status).toBe(200)
    expect((await res.json())).toEqual([{ id: '1', key: 'OTS', name: 'Demo' }])
  })
  it('404s when the connection is missing', async () => {
    svc.listProjects.mockResolvedValueOnce(null)
    expect((await fetch(`${url}/c-x/projects`)).status).toBe(404)
  })
  it('502s when the tracker is unreachable', async () => {
    svc.listProjects.mockRejectedValueOnce(new Error('[jira] listProjects: 500'))
    expect((await fetch(`${url}/c-1/projects`)).status).toBe(502)
  })
})
