/**
 * The account-service OAuth config reader.
 *
 * Pure function over environment settings, so no Mongo. The branches
 * that matter are the two failure shapes: dormant (all blank) must be
 * silent, and partial (some blank) must be loud, because those are the
 * difference between "this install hands nobody over" and "this install
 * meant to and cannot".
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  accountServiceOAuthClient,
  assertHandoffScope,
  handoffSettingsPresent,
  customClaimsForOrgs,
  internalClaim,
  standardProfileClaims,
  CLAIM,
} from '../accountServiceOAuth.js'

const KEYS = [
  'ACCOUNT_SERVICE_OAUTH_CLIENT_ID',
  'ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET',
  'ACCOUNT_SERVICE_OAUTH_REDIRECT_URI',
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

function setAll(redirect = 'https://accounts.example.com/oauth/callback') {
  process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID = 'ottotester-hosted'
  process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET = 'a-shared-secret'
  process.env.ACCOUNT_SERVICE_OAUTH_REDIRECT_URI = redirect
}

describe('accountServiceOAuthClient', () => {
  it('returns null when nothing is set — a dormant install is silent', () => {
    expect(accountServiceOAuthClient()).toBeNull()
  })

  it('reads all three when present', () => {
    setAll()
    expect(accountServiceOAuthClient()).toEqual({
      clientId: 'ottotester-hosted',
      clientSecret: 'a-shared-secret',
      redirectUri: 'https://accounts.example.com/oauth/callback',
    })
  })

  it('throws naming the missing setting when only some are set', () => {
    process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID = 'ottotester-hosted'
    expect(() => accountServiceOAuthClient()).toThrow(
      /ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET, ACCOUNT_SERVICE_OAUTH_REDIRECT_URI/,
    )
  })

  it('refuses a redirect that is not a full address', () => {
    setAll('/oauth/callback')
    expect(() => accountServiceOAuthClient()).toThrow(/not a usable redirect/)
  })

  it('refuses a non-https redirect on a public host', () => {
    setAll('http://accounts.example.com/oauth/callback')
    expect(() => accountServiceOAuthClient()).toThrow(/HTTPS|loopback/i)
  })

  it('allows http on localhost for local testing', () => {
    setAll('http://localhost:3000/oauth/callback')
    expect(accountServiceOAuthClient()?.redirectUri).toBe('http://localhost:3000/oauth/callback')
  })

  it('allows http on a *.localhost name — the integration stack address', () => {
    // The integration redirect_uri: a *.localhost name the browser and
    // both containers resolve to one Caddy over http, and which the
    // flow's own rule allows (unlike host.docker.internal).
    setAll('http://otto.localhost:8090/account/api/auth/callback/ottotester')
    expect(accountServiceOAuthClient()?.redirectUri).toBe(
      'http://otto.localhost:8090/account/api/auth/callback/ottotester',
    )
  })

  it('refuses http on host.docker.internal — the flow rejects it, so boot must too', () => {
    // The trap this guards: an earlier version allowed this at boot, and
    // the sign-in flow then refused it at authorize with an https error.
    setAll('http://host.docker.internal:8090/account/api/auth/callback/ottotester')
    expect(() => accountServiceOAuthClient()).toThrow(/HTTPS|loopback/i)
  })

  it('allows http on a 127.0.0.0/8 address', () => {
    setAll('http://127.0.0.1:8090/cb')
    expect(accountServiceOAuthClient()?.redirectUri).toBe('http://127.0.0.1:8090/cb')
  })

  it('accepts a trailing-dot *.localhost, matching the flow', () => {
    // The old hand-rolled mirror rejected this; the flow's schema strips
    // the trailing dot before classifying, so it is a loopback host and
    // http is allowed. Proves boot now follows the schema, not a copy.
    setAll('http://otto.localhost.:8090/cb')
    expect(accountServiceOAuthClient()?.redirectUri).toBe('http://otto.localhost.:8090/cb')
  })

  it('refuses a redirect with a dangerous scheme', () => {
    setAll('javascript:alert(1)')
    expect(() => accountServiceOAuthClient()).toThrow(/not a usable redirect/)
  })
})

describe('standardProfileClaims', () => {
  const user = { email: 'dana@example.com', emailVerified: true, name: 'Dana', image: 'https://img/x.png' }

  it('emits email, email_verified, name and picture for openid profile email', () => {
    // The bug this guards: oauth-provider does not put standard claims on
    // the ID token, so without these the account service reads no email.
    expect(standardProfileClaims(user, ['openid', 'profile', 'email'])).toEqual({
      email: 'dana@example.com',
      email_verified: true,
      name: 'Dana',
      picture: 'https://img/x.png',
    })
  })

  it('email_verified is a real boolean, false when unverified', () => {
    // The account service writes this onto its person; a string or a
    // missing value there is the difference between billable and blocked.
    const claims = standardProfileClaims({ email: 'x@y.com', emailVerified: false }, ['email'])
    expect(claims.email_verified).toBe(false)
    expect(typeof claims.email_verified).toBe('boolean')
  })

  it('omits email claims when the email scope is absent', () => {
    const claims = standardProfileClaims(user, ['openid', 'profile'])
    expect(claims).not.toHaveProperty('email')
    expect(claims).not.toHaveProperty('email_verified')
    expect(claims.name).toBe('Dana')
  })

  it('omits profile claims when the profile scope is absent', () => {
    const claims = standardProfileClaims(user, ['openid', 'email'])
    expect(claims).not.toHaveProperty('name')
    expect(claims).not.toHaveProperty('picture')
    expect(claims.email).toBe('dana@example.com')
  })
})

describe('customClaimsForOrgs', () => {
  it('names the organization and role when there is exactly one', () => {
    expect(customClaimsForOrgs([{ id: 'org-1', role: 'reviewer' }])).toEqual({
      [CLAIM.org]: 'org-1',
      [CLAIM.role]: 'reviewer',
    })
  })

  it('names nothing when the person belongs to no organization', () => {
    expect(customClaimsForOrgs([])).toEqual({})
  })

  it('names nothing when the person belongs to more than one — no guessing', () => {
    // The failure this guards: picking the older of two and linking a
    // customer's billing to the wrong organization.
    expect(
      customClaimsForOrgs([
        { id: 'org-old', role: 'owner' },
        { id: 'org-new', role: 'reviewer' },
      ]),
    ).toEqual({})
  })
})

describe('internalClaim', () => {
  it('marks a global admin true on a server that hosts customers', () => {
    expect(internalClaim(true, 'organization')).toEqual({ [CLAIM.internal]: true })
  })

  it('names nothing for a non-admin', () => {
    // Absent, not false: the account service reads presence, and a stray
    // false would still be a claim to reason about.
    expect(internalClaim(false, 'organization')).toEqual({})
  })

  it('never marks anyone on an install-scope server, a global admin included', () => {
    // A self-hosted install's owner is its global admin; marking them as
    // our staff would open them a no-payment account.
    expect(internalClaim(true, 'install')).toEqual({})
    expect(internalClaim(false, 'install')).toEqual({})
  })
})

describe('assertHandoffScope', () => {
  it('lets a server that hosts customers hand them over', () => {
    expect(() => assertHandoffScope(true, 'organization')).not.toThrow()
  })

  it('does nothing when no handoff setting is filled in, whatever the scope', () => {
    expect(() => assertHandoffScope(false, 'install')).not.toThrow()
    expect(() => assertHandoffScope(false, 'organization')).not.toThrow()
  })

  it('refuses an install-scope server with any handoff setting filled in, naming every setting', () => {
    expect(() => assertHandoffScope(true, 'install')).toThrow(/ACCOUNT_SCOPE=organization/)
    let message = ''
    try { assertHandoffScope(true, 'install') } catch (err) { message = err instanceof Error ? err.message : String(err) }
    for (const key of KEYS) expect(message).toContain(key)
  })
})

describe('handoffSettingsPresent', () => {
  beforeEach(() => { for (const k of KEYS) delete process.env[k] })
  afterEach(() => { for (const k of KEYS) delete process.env[k] })

  it('is false with every setting blank or only spaces', () => {
    expect(handoffSettingsPresent()).toBe(false)
    process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID = '   '
    expect(handoffSettingsPresent()).toBe(false)
  })

  it('is true with any one setting filled in, without checking its value', () => {
    process.env.ACCOUNT_SERVICE_OAUTH_REDIRECT_URI = 'not a url at all'
    expect(handoffSettingsPresent()).toBe(true)
  })
})
