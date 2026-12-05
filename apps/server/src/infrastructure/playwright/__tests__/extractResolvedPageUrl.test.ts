/**
 * `extractResolvedPageUrl` pulls the resolved post-redirect URL
 * from a tool result. Playwright's test MCP backend emits
 * `- Page URL: <page.url()>` AFTER the navigation settles, so this is the
 * address the matcher must see (a redirect IdP like Login.gov is
 * invisible in the requested URL). Pure — no MCP subprocess needed.
 *
 * Plus `readSettledNavigation`, which decides whether a result
 * reports a settled navigation to observe. The trigger is the settled URL,
 * NOT the tool name: gating on `browser_navigate` missed every federated
 * sign-in reached by clicking a link that redirects.
 */
import { describe, it, expect } from 'vitest'
import { extractResolvedPageUrl, readSettledNavigation } from '@server/infrastructure/playwright/mcpClient.js'

const PAGE = (url: string) => `### Page state\n- Page URL: ${url}\n- Page Title: Sign in`
const IDP = 'https://idp.int.identitysandbox.gov/'

describe('extractResolvedPageUrl', () => {
  it('reads the resolved URL from the Page URL line', () => {
    const content = [
      '### Ran Playwright code',
      '### Page state',
      '- Page URL: https://idp.int.identitysandbox.gov/',
      '- Page Title: Sign in | Login.gov',
    ].join('\n')
    expect(extractResolvedPageUrl(content)).toBe('https://idp.int.identitysandbox.gov/')
  })

  it('returns null when no Page URL line is present', () => {
    expect(extractResolvedPageUrl('Navigation failed: net::ERR_ABORTED')).toBeNull()
  })

  it('captures only the URL token, not the trailing title line', () => {
    const content = '- Page URL: https://secure.login.gov/account?x=1\n- Page Title: Account'
    expect(extractResolvedPageUrl(content)).toBe('https://secure.login.gov/account?x=1')
  })
})

describe('readSettledNavigation', () => {
  it('observes a settled url regardless of which tool produced it', () => {
    // A click that redirects into the IdP reports the same Page URL line
    // an explicit navigate would — and must be observed identically.
    expect(readSettledNavigation({ element: 'Sign in link', ref: 'e12' }, PAGE(IDP)))
      .toEqual({ resolvedUrl: IDP, requestedUrl: undefined, ranStep: null })
  })

  it('carries the requested url only when the call named a destination', () => {
    const entry = 'https://staging.simpler.grants.gov/api/auth/login'
    expect(readSettledNavigation({ url: entry }, PAGE(IDP)))
      .toEqual({ resolvedUrl: IDP, requestedUrl: entry, ranStep: null })
  })

  it('ignores a non-string url arg rather than guessing an entry', () => {
    expect(readSettledNavigation({ url: 42 }, PAGE(IDP)))
      .toEqual({ resolvedUrl: IDP, requestedUrl: undefined, ranStep: null })
  })

  it('returns null when the result exposes no settled url (never guesses)', () => {
    // The no-guess rule: NEVER fall back to the requested url — for a
    // redirect IdP it names the app, not the provider.
    expect(readSettledNavigation({ url: 'https://app.example/login' }, 'Navigation failed')).toBeNull()
  })
})

/**
 * The settled-navigation read also carries the ACTION that caused it,
 * parsed from the Playwright code the MCP server echoes back.
 *
 * This is the only place the tool-result body is in scope; the observer sees
 * urls alone, which is why the parse happens here rather than there. `null`
 * is the answer for anything outside the recorded-step allowlist, and the
 * observer must treat that as a gap in the sequence, not as "no action".
 */
describe('readSettledNavigation — the action that caused the navigation', () => {
  const withCode = (code: string) =>
    `### Ran Playwright code\n\`\`\`js\n${code}\n\`\`\`\n### Page\n- Page URL: ${IDP}`

  it('carries the parsed click that produced the navigation', () => {
    const out = readSettledNavigation(
      { element: 'Sign in link', ref: 'e12' },
      withCode("await page.getByRole('link', { name: 'Sign in' }).click();"),
    )
    expect(out?.ranStep).toEqual({
      action: 'click',
      locator: { type: 'role', role: 'link', name: 'Sign in' },
    })
  })

  it('reports null for an action outside the allowlist, so the observer sees a gap', () => {
    const out = readSettledNavigation({}, withCode("await page.goto('https://app.example.gov/login');"))
    expect(out?.ranStep).toBeNull()
  })

  it('reports null when the result carries no code block at all', () => {
    expect(readSettledNavigation({}, PAGE(IDP))?.ranStep).toBeNull()
  })
})
