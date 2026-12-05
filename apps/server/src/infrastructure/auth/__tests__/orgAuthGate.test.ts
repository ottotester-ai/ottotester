/**
 * The gate in front of the auth library's organization and sign-on
 * endpoints. The real-key cases are in `limitedKeys.integration.test.ts`;
 * this covers what a real key can't easily reach: a key whose stored
 * limits couldn't be read, which `resolveSession` turns into no session.
 * The session cache is filled in by hand, as in `superadmin.test.ts`.
 */
import { describe, expect, it } from 'vitest'
import type { Request, Response } from 'express'
import { requireUnlimitedTokenForOrgAuth } from '../middleware.js'

async function run(req: Record<string, unknown>) {
  const res = {
    statusCode: 200,
    status(n: number) {
      this.statusCode = n
      return this
    },
    json() {
      return this
    },
  }
  let next = false
  await requireUnlimitedTokenForOrgAuth(
    { _sessionResolved: true, ...req } as unknown as Request,
    res as unknown as Response,
    () => { next = true },
  )
  return { next, status: res.statusCode }
}

const user = { id: 'u1', email: 'u1@example.test' }

describe('requireUnlimitedTokenForOrgAuth', () => {
  it('refuses a key that did not resolve, so the handler never signs it in', async () => {
    expect(await run({ headers: { authorization: 'Bearer otto_pat_abc' }, _sessionUser: null })).toEqual({ next: false, status: 401 })
    expect(await run({ headers: { 'x-api-key': 'otto_pat_abc' }, _sessionUser: null })).toEqual({ next: false, status: 401 })
  })

  it('lets a request with no session and no key through, for the sign-in steps', async () => {
    expect(await run({ headers: {}, _sessionUser: null })).toEqual({ next: true, status: 200 })
  })

  it('refuses a workspace-limited key, including one whose list came out empty', async () => {
    const headers = { authorization: 'Bearer otto_pat_abc' }
    expect(await run({ headers, _sessionUser: user, _apiKeyScope: ['ws1'] })).toEqual({ next: false, status: 403 })
    expect(await run({ headers, _sessionUser: user, _apiKeyScope: [] })).toEqual({ next: false, status: 403 })
  })

  it('lets a browser session and an unrestricted key through', async () => {
    expect(await run({ headers: {}, _sessionUser: user })).toEqual({ next: true, status: 200 })
    expect(await run({ headers: { authorization: 'Bearer otto_pat_abc' }, _sessionUser: user, _apiKeyScope: null })).toEqual({ next: true, status: 200 })
  })
})
