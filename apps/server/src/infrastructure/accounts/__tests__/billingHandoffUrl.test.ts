/**
 * The browser-facing account address and the handoff-start URL it builds.
 *
 * `accountServicePublicUrl()` and `billingHandoffStartUrl()` are pure over
 * the environment, so no Mongo. The branches that matter: the URL appears
 * only when BOTH the OAuth provider and the public address are configured, a
 * partial OAuth config throws rather than reading as "off", and a bad public
 * address is refused.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { accountServicePublicUrl, billingHandoffStartUrl } from '../accountServiceConfig.js'

const KEYS = [
  'ACCOUNT_SERVICE_OAUTH_CLIENT_ID',
  'ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET',
  'ACCOUNT_SERVICE_OAUTH_REDIRECT_URI',
  'ACCOUNT_SERVICE_PUBLIC_URL',
] as const

const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const k of KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
})

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

function setOAuth(redirect = 'https://accounts.example.com/cb') {
  process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID = 'ottotester-hosted'
  process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET = 'a-shared-secret'
  process.env.ACCOUNT_SERVICE_OAUTH_REDIRECT_URI = redirect
}

describe('accountServicePublicUrl', () => {
  it('is empty when unset', () => {
    expect(accountServicePublicUrl()).toBe('')
  })

  it('returns a valid https address', () => {
    process.env.ACCOUNT_SERVICE_PUBLIC_URL = 'https://cloud.ottotester.ai'
    expect(accountServicePublicUrl()).toBe('https://cloud.ottotester.ai')
  })

  it('allows http on a *.localhost name — the integration address', () => {
    process.env.ACCOUNT_SERVICE_PUBLIC_URL = 'http://otto.localhost:8090/account'
    expect(accountServicePublicUrl()).toBe('http://otto.localhost:8090/account')
  })

  it('refuses http on a public host', () => {
    process.env.ACCOUNT_SERVICE_PUBLIC_URL = 'http://cloud.ottotester.ai'
    expect(() => accountServicePublicUrl()).toThrow(/ACCOUNT_SERVICE_PUBLIC_URL/)
  })

  it('refuses a dangerous scheme', () => {
    process.env.ACCOUNT_SERVICE_PUBLIC_URL = 'javascript:alert(1)'
    expect(() => accountServicePublicUrl()).toThrow(/ACCOUNT_SERVICE_PUBLIC_URL/)
  })

  it('refuses a base address with a query string — /handoff/start would splice wrong', () => {
    process.env.ACCOUNT_SERVICE_PUBLIC_URL = 'https://account.example/app?tenant=1'
    expect(() => accountServicePublicUrl()).toThrow(/ACCOUNT_SERVICE_PUBLIC_URL/)
  })

  it('refuses a base address with a fragment', () => {
    process.env.ACCOUNT_SERVICE_PUBLIC_URL = 'https://account.example/app#x'
    expect(() => accountServicePublicUrl()).toThrow(/ACCOUNT_SERVICE_PUBLIC_URL/)
  })

  // The boot check (index.ts calls this) must refuse a bad address whether or
  // not the OAuth provider is set, because it validates the public URL on its
  // own, not through billingHandoffStartUrl (which short-circuits on absent
  // OAuth and would never look at the URL).
  it('refuses a bad address at boot with the OAuth provider absent', () => {
    process.env.ACCOUNT_SERVICE_PUBLIC_URL = 'https://account.example/app?tenant=1'
    expect(() => accountServicePublicUrl()).toThrow(/ACCOUNT_SERVICE_PUBLIC_URL/)
  })

  it('refuses a bad address at boot with the OAuth provider present', () => {
    setOAuth()
    process.env.ACCOUNT_SERVICE_PUBLIC_URL = 'https://account.example/app?tenant=1'
    expect(() => accountServicePublicUrl()).toThrow(/ACCOUNT_SERVICE_PUBLIC_URL/)
  })
})

describe('billingHandoffStartUrl', () => {
  it('is null when the OAuth provider is not configured, even with a public URL', () => {
    process.env.ACCOUNT_SERVICE_PUBLIC_URL = 'https://cloud.ottotester.ai'
    expect(billingHandoffStartUrl()).toBeNull()
  })

  it('is null when the OAuth provider is configured but no public URL is set', () => {
    setOAuth()
    expect(billingHandoffStartUrl()).toBeNull()
  })

  it('is the public URL plus /handoff/start when both are configured', () => {
    setOAuth()
    process.env.ACCOUNT_SERVICE_PUBLIC_URL = 'https://cloud.ottotester.ai'
    expect(billingHandoffStartUrl()).toBe('https://cloud.ottotester.ai/handoff/start')
  })

  it('keeps the mount prefix and does not double the slash', () => {
    setOAuth('http://otto.localhost:8090/account/api/auth/callback/ottotester')
    process.env.ACCOUNT_SERVICE_PUBLIC_URL = 'http://otto.localhost:8090/account/'
    expect(billingHandoffStartUrl()).toBe('http://otto.localhost:8090/account/handoff/start')
  })

  it('propagates a partial OAuth configuration as a throw, not a null', () => {
    // Only the client id is set. The OAuth reader throws on a partial config
    // by design, and the handoff URL must not swallow that into "off".
    process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID = 'ottotester-hosted'
    process.env.ACCOUNT_SERVICE_PUBLIC_URL = 'https://cloud.ottotester.ai'
    expect(() => billingHandoffStartUrl()).toThrow()
  })
})
