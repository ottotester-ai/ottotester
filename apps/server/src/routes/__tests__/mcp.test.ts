/**
 * The `/mcp` door: who may knock. The API's own sign-in (`requireSession`)
 * is replaced by a stand-in whose answer each test sets, so these tests pin
 * what the door adds on top of it: a token is required even with a cookie,
 * the session must have come from that token, every request is checked on
 * its own, and a signed-in caller reaches the tools.
 */
import express, { type Request, type Response, type NextFunction } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** What the stand-in sign-in does on the next request. */
const signIn = vi.hoisted(() => ({
  answer: 'token' as 'token' | 'cookie' | 'revoked' | 'operator',
  calls: 0,
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, res: Response, next: NextFunction) => {
    signIn.calls += 1
    if (signIn.answer === 'revoked') return res.status(401).json({ error: 'Authentication required' })
    if (signIn.answer === 'operator') return res.status(403).json({ error: 'Operator token is not valid on this route' })
    req.user = { id: 'u-1', email: 'u@x.io' } as never
    if (signIn.answer === 'token') req._apiKeyId = 'key-1'
    next()
  },
}))

vi.mock('@server/infrastructure/auth/betterAuth.js', () => ({
  getAuth: () => ({ options: { baseURL: 'http://localhost:8090', basePath: '/api/auth' } }),
}))
process.env.FRONTEND_URL = 'http://localhost:8090'

const { default: mcpRouter, protectedResourceMetadata } = await import('@server/routes/mcp.js')

let base = ''
let close: () => Promise<void> = async () => {}

beforeEach(async () => {
  signIn.answer = 'token'
  signIn.calls = 0
  const app = express()
  app.use(express.json())
  app.use('/mcp', mcpRouter)
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResourceMetadata)
  const server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  close = () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
})

afterEach(async () => {
  await close()
})

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
}
const LIST_TOOLS = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }

function post(body: unknown, headers: Record<string, string> = {}) {
  return fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  })
}

const WITH_TOKEN = { authorization: 'Bearer otto_pat_valid' }

describe('POST /mcp', () => {
  it('refuses a request with no token, before signing in, and says where to sign in', async () => {
    const res = await post(INITIALIZE)
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="http://localhost:8090/.well-known/oauth-protected-resource/mcp"',
    )
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/personal access token/)
    expect(signIn.calls).toBe(0)
  })

  it('refuses a request that carries only a browser cookie', async () => {
    signIn.answer = 'cookie'
    const res = await post(INITIALIZE, { cookie: 'better-auth.session_token=abc' })
    expect(res.status).toBe(401)
    expect(signIn.calls).toBe(0)
  })

  it('refuses a cookie session that rode along with a token that matched nothing', async () => {
    signIn.answer = 'cookie'
    const res = await post(INITIALIZE, { ...WITH_TOKEN, cookie: 'better-auth.session_token=abc' })
    expect(res.status).toBe(401)
  })

  it("passes on the API's refusal of an operator token", async () => {
    signIn.answer = 'operator'
    const res = await post(INITIALIZE, WITH_TOKEN)
    expect(res.status).toBe(403)
  })

  it('accepts the token as x-api-key too', async () => {
    const res = await post(INITIALIZE, { 'x-api-key': 'otto_pat_valid' })
    expect(res.status).toBe(200)
  })

  it('lets a signed-in caller connect and list the tools', async () => {
    const init = await post(INITIALIZE, WITH_TOKEN)
    expect(init.status).toBe(200)
    expect(((await init.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe('OttoTester')

    expect(init.headers.get('www-authenticate')).toBeNull()

    const list = await post(LIST_TOOLS, WITH_TOKEN)
    expect(list.status).toBe(200)
    const tools = ((await list.json()) as { result: { tools: Array<{ name: string }> } }).result.tools
    expect(tools.map(t => t.name)).toContain('start_run')
  })

  it('checks the token on every request, so one revoked after connecting stops working', async () => {
    expect((await post(INITIALIZE, WITH_TOKEN)).status).toBe(200)
    signIn.answer = 'revoked'
    expect((await post(LIST_TOOLS, WITH_TOKEN)).status).toBe(401)
    expect(signIn.calls).toBe(2)
  })
})

describe('the protected-resource document', () => {
  it('names /mcp and the sign-in provider at the install address', async () => {
    const res = await fetch(base.replace(/\/mcp$/, '/.well-known/oauth-protected-resource/mcp'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      resource: 'http://localhost:8090/mcp',
      authorization_servers: ['http://localhost:8090/api/auth'],
      scopes_supported: ['profile', 'email'],
      bearer_methods_supported: ['header'],
      resource_name: 'OttoTester',
    })
  })
})

describe('GET and DELETE /mcp', () => {
  it.each(['GET', 'DELETE'])('answers %s with 405, since nothing is kept between requests', async method => {
    const res = await fetch(base, { method })
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('POST')
  })
})
