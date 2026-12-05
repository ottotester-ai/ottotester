/**
 * `detectAuthCandidates` — the scanner's catalog-agnostic discovery of
 * off-origin auth URLs (L3 of the deterministic sign-in-helper
 * resolution design). The scanner only REPORTS what it observed; the
 * fixtures resolver (run-start L2) decides whether any candidate maps to
 * a curated helper. These tests pin the detection invariants:
 *
 *   - a cross-registrable-site redirect (the fetch already followed it)
 *     is reported as source:'redirect'
 *   - a plain http→https / apex→www hop is NOT a candidate (same site)
 *   - an off-origin "sign in"-ish anchor is reported as source:'href'
 *   - same-site anchors and non-auth off-origin anchors are ignored
 *   - dedup, relative-href resolution, and malformed-input safety
 *
 * Pure function, no network — the scanner's `fetch` (which already
 * follows redirects) is the only network touch and lives in the caller.
 */
import { describe, it, expect, vi } from 'vitest'

// `detectAuthCandidates` is a pure function, but importing scanner.js
// pulls its module-level deps. Stub the observability provider so the
// import graph doesn't reach `@sentry/node` (a container-only dep absent
// on the host), matching the stub the other scanner tests use.
vi.mock('@server/infrastructure/observability/index.js', () => ({
  getProvider: () => ({ startScanTrace: () => null, endScanTrace: () => {} }),
}))

import { detectAuthCandidates } from '../scanner.js'

const APP = 'https://app.agency.gov/'

describe('detectAuthCandidates — redirect signal', () => {
  it('reports a redirect to a DIFFERENT registrable site as source:redirect', () => {
    const out = detectAuthCandidates('<html></html>', APP, 'https://secure.login.gov/')
    expect(out).toContainEqual({ url: 'https://secure.login.gov/', source: 'redirect' })
  })

  it('does NOT report a same-site http→https / apex→www redirect', () => {
    expect(detectAuthCandidates('<html></html>', 'http://app.agency.gov/', 'https://app.agency.gov/')).toEqual([])
    expect(detectAuthCandidates('<html></html>', APP, 'https://www.app.agency.gov/')).toEqual([])
  })

  it('does NOT report when fetch did not redirect (finalUrl === requestedUrl)', () => {
    expect(detectAuthCandidates('<html></html>', APP, APP)).toEqual([])
  })
})

describe('detectAuthCandidates — anchor signal', () => {
  it('reports an off-origin "Sign in" anchor as source:href', () => {
    const html = `<a href="https://secure.login.gov/openid">Sign in with Login.gov</a>`
    expect(detectAuthCandidates(html, APP, APP)).toContainEqual({
      url: 'https://secure.login.gov/openid',
      source: 'href',
    })
  })

  it('matches on auth-ish keywords in the href even when the link text does not', () => {
    const html = `<a href="https://idp.int.identitysandbox.gov/login">Continue</a>`
    expect(detectAuthCandidates(html, APP, APP)).toContainEqual({
      url: 'https://idp.int.identitysandbox.gov/login',
      source: 'href',
    })
  })

  it('ignores same-site anchors even if they look like login links', () => {
    const html = `<a href="/login">Log in</a><a href="https://app.agency.gov/signin">Sign in</a>`
    expect(detectAuthCandidates(html, APP, APP)).toEqual([])
  })

  it('ignores off-origin anchors that are not auth-related', () => {
    const html = `<a href="https://twitter.com/agency">Follow us</a>`
    expect(detectAuthCandidates(html, APP, APP)).toEqual([])
  })

  it('ignores non-http(s) schemes (mailto:, javascript:)', () => {
    const html = `<a href="mailto:signin@agency.gov">Sign in by email</a>`
    expect(detectAuthCandidates(html, APP, APP)).toEqual([])
  })

  it('resolves a relative auth href against the post-redirect document URL (finalUrl), not requestedUrl', () => {
    // The app redirected to the IdP, so the HTML is the IdP's page with a
    // relative "/sign_in" link. Resolved against finalUrl it points at the
    // IdP (off the app's site → captured); resolved against the
    // pre-redirect app URL it would wrongly look same-site and be dropped.
    const out = detectAuthCandidates('<a href="/sign_in">Sign in</a>', APP, 'https://secure.login.gov/landing')
    expect(out).toContainEqual({ url: 'https://secure.login.gov/landing', source: 'redirect' })
    expect(out).toContainEqual({ url: 'https://secure.login.gov/sign_in', source: 'href' })
  })
})

describe('detectAuthCandidates — dedup + safety', () => {
  it('dedupes a URL that appears as both the redirect and an anchor', () => {
    const html = `<a href="https://secure.login.gov/">Sign in</a>`
    const out = detectAuthCandidates(html, APP, 'https://secure.login.gov/')
    expect(out.filter(c => c.url === 'https://secure.login.gov/')).toHaveLength(1)
    // The redirect signal wins (observed first).
    expect(out[0]).toEqual({ url: 'https://secure.login.gov/', source: 'redirect' })
  })

  it('returns [] for a malformed requested URL rather than throwing', () => {
    expect(detectAuthCandidates('<a href="https://secure.login.gov/">Sign in</a>', 'not a url', 'not a url')).toEqual([])
  })

  it('captures multiple distinct off-origin IdP links', () => {
    const html = `
      <a href="https://secure.login.gov/">Sign in with Login.gov</a>
      <a href="https://agency.okta.com/sso">Staff SSO login</a>
    `
    const urls = detectAuthCandidates(html, APP, APP).map(c => c.url)
    expect(urls).toContain('https://secure.login.gov/')
    expect(urls).toContain('https://agency.okta.com/sso')
  })
})
