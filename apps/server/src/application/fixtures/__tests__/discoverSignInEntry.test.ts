/**
 * Locks the contract of `discoverSignInEntryUrl` (the probe helper used by
 * `sign_in_resolver`'s post-success discovery pass):
 *
 *   - Probes every hint in order until one 3xx-redirects to a URL the IdP
 *     pattern matches; that candidate wins.
 *   - 2xx responses do NOT match (the helper is shaped around federated
 *     redirects, not in-app forms).
 *   - 3xx with a non-IdP Location is skipped (the matcher is what makes
 *     this safe — a generic `/login` that redirects to the same app does
 *     not get mistaken for the auth entry).
 *   - Network errors / timeouts on one candidate do not block the rest.
 *   - Empty hint list, malformed baseUrl, and "nothing matched" all return
 *     `undefined` rather than throwing, since the caller treats absence as
 *     "operator may type the URL by hand" (the baseline before discovery).
 *
 * No real network calls — `fetchFn` is injected per test.
 */
import { describe, it, expect, vi } from 'vitest'

import { discoverSignInEntryUrl } from '@server/application/fixtures/discoverSignInEntry.js'

const IDP_PATTERN = /(^|\.)login\.gov$|identitysandbox\.gov/i

function redirectResponse(location: string, status = 302): Response {
  return {
    status,
    headers: new Headers({ location }),
  } as unknown as Response
}

function nonRedirectResponse(status = 200): Response {
  return {
    status,
    headers: new Headers(),
  } as unknown as Response
}

/**
 * Route a probe by URL rather than by call order. A single
 * candidate can issue several requests as its redirect chain is followed, so
 * `mockResolvedValueOnce` sequencing no longer lines up one-to-one with
 * candidates. Anything unrouted answers 404 — an unlisted URL is simply a
 * path the fake app does not serve.
 */
function routes(table: Record<string, Response>, url: string): Response {
  return table[url] ?? nonRedirectResponse(404)
}

describe('discoverSignInEntryUrl', () => {
  it('returns the first hint whose 3xx Location matches the IdP pattern', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(nonRedirectResponse(404))
      .mockResolvedValueOnce(redirectResponse('https://idp.int.identitysandbox.gov/openid_connect/authorize?...'))
      .mockResolvedValueOnce(redirectResponse('https://idp.int.identitysandbox.gov/openid_connect/authorize?...'))
    const out = await discoverSignInEntryUrl(
      'https://staging.simpler.grants.gov/',
      ['/api/auth/login', '/auth/login', '/login'],
      IDP_PATTERN,
      { fetchFn },
    )
    expect(out).toBe('https://staging.simpler.grants.gov/auth/login')
    // Should NOT have continued past the first matching candidate.
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it('treats 308 the same as 302 (any 3xx counts)', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(redirectResponse('https://idp.int.identitysandbox.gov/x', 308))
    const out = await discoverSignInEntryUrl(
      'https://app.example.com',
      ['/sign-in'],
      IDP_PATTERN,
      { fetchFn },
    )
    expect(out).toBe('https://app.example.com/sign-in')
  })

  it('ignores 2xx responses (the helper only counts federated redirects)', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(nonRedirectResponse(200))
    const out = await discoverSignInEntryUrl(
      'https://app.example.com',
      ['/login'],
      IDP_PATTERN,
      { fetchFn },
    )
    expect(out).toBeUndefined()
  })

  it('skips a chain that never reaches the IdP pattern', async () => {
    // /login redirects to an in-app /dashboard, which is a normal page — so
    // we DO NOT mistake /login for the auth-entry URL. The matcher is what
    // makes the probe safe to run against unknown apps. Routed by URL rather
    // than call order because a chain now issues more than one request per
    // candidate.
    const fetchFn = vi.fn(async (url: string) => routes({
      'https://app.example.com/login': redirectResponse('https://app.example.com/dashboard'),
      'https://app.example.com/dashboard': nonRedirectResponse(200),
      'https://app.example.com/auth/login': redirectResponse('https://idp.int.identitysandbox.gov/x'),
    }, url))
    const out = await discoverSignInEntryUrl(
      'https://app.example.com',
      ['/login', '/auth/login'],
      IDP_PATTERN,
      { fetchFn: fetchFn as unknown as typeof fetch },
    )
    expect(out).toBe('https://app.example.com/auth/login')
  })

  // ── The provider is often several hops in ──────────────────────────────

  it('matches when the IdP is reached after more than one redirect', async () => {
    // The real staging.simpler.grants.gov shape: the app hands off to its own
    // API host first, and only that host redirects to Login.gov. Reading just
    // the first Location rejected this — the candidate that was actually
    // correct, and the first one tried.
    const fetchFn = vi.fn(async (url: string) => routes({
      'https://app.example.gov/api/auth/login': redirectResponse('https://api.app.example.gov/v1/users/login', 307),
      'https://api.app.example.gov/v1/users/login': redirectResponse('https://idp.int.identitysandbox.gov/openid_connect/authorize?client_id=x'),
    }, url))
    const out = await discoverSignInEntryUrl(
      'https://app.example.gov',
      ['/api/auth/login'],
      IDP_PATTERN,
      { fetchFn: fetchFn as unknown as typeof fetch },
    )
    // Returns the app-owned ENTRY, not the provider URL the chain ends at.
    expect(out).toBe('https://app.example.gov/api/auth/login')
  })

  it('follows relative Location headers at every hop, not just the first', async () => {
    const fetchFn = vi.fn(async (url: string) => routes({
      'https://app.example.gov/login': redirectResponse('/auth/handoff'),
      'https://app.example.gov/auth/handoff': redirectResponse('https://idp.int.identitysandbox.gov/x'),
    }, url))
    const out = await discoverSignInEntryUrl(
      'https://app.example.gov',
      ['/login'],
      IDP_PATTERN,
      { fetchFn: fetchFn as unknown as typeof fetch },
    )
    expect(out).toBe('https://app.example.gov/login')
  })

  it('terminates on a redirect loop instead of spinning until the timeout', async () => {
    const fetchFn = vi.fn(async (url: string) => routes({
      'https://app.example.com/login': redirectResponse('https://app.example.com/a'),
      'https://app.example.com/a': redirectResponse('https://app.example.com/login'),
    }, url))
    const out = await discoverSignInEntryUrl(
      'https://app.example.com',
      ['/login'],
      IDP_PATTERN,
      { fetchFn: fetchFn as unknown as typeof fetch },
    )
    expect(out).toBeUndefined()
    // Stopped on the repeat rather than burning the candidate's whole budget.
    expect(fetchFn.mock.calls.length).toBeLessThanOrEqual(3)
  })

  it('gives up on a chain longer than the hop cap', async () => {
    // Every hop redirects one step further and never arrives.
    const fetchFn = vi.fn(async (url: string) => {
      const n = Number(new URL(url).pathname.replace('/hop', '')) || 0
      return redirectResponse(`https://app.example.com/hop${n + 1}`)
    })
    const out = await discoverSignInEntryUrl(
      'https://app.example.com',
      ['/hop0'],
      IDP_PATTERN,
      { fetchFn: fetchFn as unknown as typeof fetch },
    )
    expect(out).toBeUndefined()
    // Bounded: the cap is 5 hops, so this cannot run away.
    expect(fetchFn.mock.calls.length).toBeLessThanOrEqual(7)
  })

  it('falls through a candidate that throws (network error, timeout, DNS) and tries the next one', async () => {
    const fetchFn = vi.fn()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce(redirectResponse('https://idp.int.identitysandbox.gov/x'))
    const out = await discoverSignInEntryUrl(
      'https://app.example.com',
      ['/api/auth/login', '/auth/login'],
      IDP_PATTERN,
      { fetchFn },
    )
    expect(out).toBe('https://app.example.com/auth/login')
  })

  it('returns undefined when no candidate matches', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(nonRedirectResponse(404))
      .mockResolvedValueOnce(redirectResponse('https://app.example.com/somewhere-else'))
    const out = await discoverSignInEntryUrl(
      'https://app.example.com',
      ['/api/auth/login', '/login'],
      IDP_PATTERN,
      { fetchFn },
    )
    expect(out).toBeUndefined()
  })

  it('returns undefined when hints are empty without calling fetch', async () => {
    const fetchFn = vi.fn()
    const out = await discoverSignInEntryUrl('https://app.example.com', [], IDP_PATTERN, { fetchFn })
    expect(out).toBeUndefined()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('returns undefined for a malformed baseUrl without throwing', async () => {
    const fetchFn = vi.fn()
    const out = await discoverSignInEntryUrl('not a url at all', ['/login'], IDP_PATTERN, { fetchFn })
    expect(out).toBeUndefined()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('passes redirect:"manual" so fetch returns the 3xx instead of following it', async () => {
    const fetchFn = vi.fn().mockResolvedValue(redirectResponse('https://idp.int.identitysandbox.gov/x'))
    await discoverSignInEntryUrl(
      'https://app.example.com',
      ['/auth/login'],
      IDP_PATTERN,
      { fetchFn },
    )
    const opts = fetchFn.mock.calls[0][1]
    expect(opts.redirect).toBe('manual')
  })
})
