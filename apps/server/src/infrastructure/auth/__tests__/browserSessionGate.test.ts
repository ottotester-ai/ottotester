/**
 * Token management and the auth library's admin actions take a browser
 * session (ADR 0042): a request that signs in with a token is refused
 * before Better Auth sees it.
 */
import { describe, expect, it } from 'vitest'
import type { Request, Response } from 'express'
import { requireBrowserSessionForAuthAdmin } from '../middleware.js'

function run(headers: Record<string, string>) {
  const res = {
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
  let next = false
  requireBrowserSessionForAuthAdmin({ headers } as unknown as Request, res as unknown as Response, () => {
    next = true
  })
  return { next, status: res.statusCode }
}

describe('requireBrowserSessionForAuthAdmin', () => {
  it('lets a browser session through', () => {
    expect(run({ cookie: 'better-auth.session_token=abc' })).toEqual({ next: true, status: 200 })
  })

  it('refuses a Bearer token', () => {
    expect(run({ authorization: 'Bearer otto_pat_abc' })).toEqual({ next: false, status: 403 })
  })

  it('refuses an x-api-key token, even beside a cookie', () => {
    expect(run({ 'x-api-key': 'otto_pat_abc', cookie: 'better-auth.session_token=abc' })).toEqual({ next: false, status: 403 })
  })
})
