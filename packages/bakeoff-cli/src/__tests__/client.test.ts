/**
 * The bake-off's start-up check. A run's cost in cents reaches only a
 * request with global-admin authority, and a sweep compares those cents, so
 * the check has to refuse any other token before the first launch rather
 * than let a sweep spend money recording costs it can't read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BakeoffApiError, BakeoffClient, COST_ACCESS_MESSAGE } from '../client.js'

/** Answers the two calls `checkAuth` makes: the results-route probe (404
 * for a run id that can't exist) and `/api/me`. */
function stubServer(me: { status: number; body?: unknown }) {
  const calls: string[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    calls.push(url)
    if (url.includes('/bi/runs/__bakeoff_preflight__')) return new Response('{}', { status: 404 })
    if (url.endsWith('/api/me')) return new Response(JSON.stringify(me.body ?? {}), { status: me.status })
    throw new Error(`unexpected call to ${url}`)
  })
  return calls
}

afterEach(() => vi.unstubAllGlobals())

const client = () => new BakeoffClient('http://otto.test', 'otto_pat_x', 'ws-1')

describe('BakeoffClient.checkAuth', () => {
  it('passes a global admin token', async () => {
    const calls = stubServer({ status: 200, body: { user: { id: 'u', isSuperadmin: true } } })
    await expect(client().checkAuth()).resolves.toBeUndefined()
    expect(calls.some(u => u.endsWith('/api/me'))).toBe(true)
  })

  it('refuses any other token, saying why and that nothing was launched', async () => {
    stubServer({ status: 200, body: { user: { id: 'u', isSuperadmin: false } } })
    const err = await client().checkAuth().catch(e => e)
    expect(err).toBeInstanceOf(BakeoffApiError)
    expect(err.message).toBe(COST_ACCESS_MESSAGE)
    expect(err.message).toMatch(/global admin/)
    expect(err.message).toMatch(/Nothing was launched/)
  })

  it('refuses a reply with no flag at all, rather than assuming', async () => {
    stubServer({ status: 200, body: { user: { id: 'u' } } })
    await expect(client().checkAuth()).rejects.toThrow(COST_ACCESS_MESSAGE)
  })

  it('says so when it cannot read who the token belongs to', async () => {
    stubServer({ status: 500 })
    await expect(client().checkAuth()).rejects.toThrow(/Unexpected 500 .*\/api\/me/)
  })
})
