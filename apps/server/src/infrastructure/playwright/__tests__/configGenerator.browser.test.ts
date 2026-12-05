/**
 * Unit tests for the configGenerator browser → device mapping.
 *
 * Contract: the generated Playwright config selects a device
 * descriptor per project that matches the chosen browser engine. Both
 * the main test project and (when fixtures are present) the fixtures
 * setup project must agree — running the login fixture on Chromium
 * while the main project runs on Firefox would produce a storage state
 * the wrong engine can't read.
 */
import { describe, it, expect } from 'vitest'
import {
  generatePlaywrightConfig,
  BROWSER_TO_DEVICE,
} from '@server/infrastructure/playwright/configGenerator.js'

describe('generatePlaywrightConfig — browser → device mapping', () => {
  const baseOptions = { baseUrl: 'https://example.com' }

  it('defaults to Desktop Chrome when no browser is supplied', () => {
    const cfg = generatePlaywrightConfig(baseOptions)
    // Project name is capitalized for display in Playwright's HTML
    // report header. Lowercase engine id is preserved in BROWSER_TO_DEVICE
    // and runtime selection — see the union-type tripwire test below.
    expect(cfg).toContain(`name: 'Chromium'`)
    expect(cfg).toContain(`devices['Desktop Chrome']`)
    expect(cfg).not.toContain(`devices['Desktop Firefox']`)
    expect(cfg).not.toContain(`devices['Desktop Safari']`)
  })

  it('emits Desktop Firefox when browser=firefox', () => {
    const cfg = generatePlaywrightConfig({ ...baseOptions, browser: 'firefox' })
    expect(cfg).toContain(`name: 'Firefox'`)
    expect(cfg).toContain(`devices['Desktop Firefox']`)
    expect(cfg).not.toContain(`devices['Desktop Chrome']`)
  })

  it('emits Desktop Safari when browser=webkit', () => {
    const cfg = generatePlaywrightConfig({ ...baseOptions, browser: 'webkit' })
    expect(cfg).toContain(`name: 'WebKit'`)
    expect(cfg).toContain(`devices['Desktop Safari']`)
    expect(cfg).not.toContain(`devices['Desktop Chrome']`)
  })

  it('applies the same device to a sign-in step as to the tests', () => {
    // A sign-in step performs a fresh login per replay (no
    // session state carried over from generation — replay is from
    // scratch). It must run on the same engine as the main project,
    // otherwise the storage state it captures is unreadable by the
    // engine the main project runs on.
    const cfg = generatePlaywrightConfig({
      ...baseOptions,
      browser: 'firefox',
      signIns: [{ name: 'Sign in as Admin', file: 'tests/_fixtures/admin.spec.ts', dependsOn: [] }],
    })
    const firefoxMatches = cfg.match(/devices\['Desktop Firefox'\]/g)
    expect(firefoxMatches?.length).toBe(2)
    expect(cfg).not.toContain(`devices['Desktop Chrome']`)
  })

  it('BROWSER_TO_DEVICE export covers every supported browser', () => {
    // Tripwire so a new BrowserType variant added to the union without
    // a device mapping fails this test instead of generating `devices['undefined']`.
    expect(BROWSER_TO_DEVICE).toEqual({
      chromium: 'Desktop Chrome',
      firefox: 'Desktop Firefox',
      webkit: 'Desktop Safari',
    })
  })
})

describe('generatePlaywrightConfig — engine-conditional UA + Sec-CH-UA', () => {
  // Chrome-flavored UA + Sec-CH-UA headers are necessary under Chromium
  // because Playwright's default UA leaks "HeadlessChrome" (blocked by
  // CloudFront/Cloudflare/Akamai). Under Firefox/WebKit those overrides
  // create a fingerprint mismatch — engine reports Firefox while
  // headers say Chrome — that bot-detection routes on. Per-engine
  // conditional handling keeps each engine's traffic internally
  // consistent.

  const baseOptions = { baseUrl: 'https://example.com' }

  it('emits Chrome userAgent + Sec-CH-UA headers under chromium', () => {
    const cfg = generatePlaywrightConfig({ ...baseOptions, browser: 'chromium' })
    expect(cfg).toContain('userAgent:')
    expect(cfg).toContain('Chrome/')
    expect(cfg).toContain(`'Sec-CH-UA':`)
    expect(cfg).toContain(`'Sec-CH-UA-Mobile':`)
    expect(cfg).toContain(`'Sec-CH-UA-Platform':`)
  })

  it('omits the Chrome userAgent + Sec-CH-UA headers under firefox', () => {
    const cfg = generatePlaywrightConfig({ ...baseOptions, browser: 'firefox' })
    expect(cfg).not.toContain('userAgent:')
    expect(cfg).not.toContain(`'Sec-CH-UA':`)
    expect(cfg).not.toContain(`'Sec-CH-UA-Mobile':`)
    expect(cfg).not.toContain(`'Sec-CH-UA-Platform':`)
    // Accept-Language stays — engine-agnostic locale preference.
    expect(cfg).toContain(`'Accept-Language': 'en-US,en;q=0.9'`)
  })

  it('omits the Chrome userAgent + Sec-CH-UA headers under webkit', () => {
    const cfg = generatePlaywrightConfig({ ...baseOptions, browser: 'webkit' })
    expect(cfg).not.toContain('userAgent:')
    expect(cfg).not.toContain(`'Sec-CH-UA':`)
    expect(cfg).toContain(`'Accept-Language': 'en-US,en;q=0.9'`)
  })
})

describe('sign-in step timeout floor', () => {
  it('gives the sign-in fixture the floor even when the main timeout is lower', () => {
    // The failure this prevents: an operator tunes the main timeout down for
    // fast feedback, and the sign-in fixture — two page loads and three form
    // submissions against a third-party IdP — silently runs out of clock,
    // reporting only "Test timeout of Nms exceeded".
    const cfg = generatePlaywrightConfig({
      baseUrl: 'https://app.example.test',
      signIns: [{ name: 'Sign in as Admin', file: 'tests/_fixtures/admin.spec.ts', dependsOn: [] }],
      timeout: 5_000,
      fixturesTimeout: 90_000,
    })
    // Main project keeps the operator's low value.
    expect(cfg).toMatch(/^\s*timeout: 5000,/m)
    // The sign-in step does not.
    expect(cfg).toMatch(/timeout: 90000,/)
  })

  it('never gives the fixture LESS than the main timeout', () => {
    // max(), not "use the floor" — raising the main timeout must raise this
    // one too, or a deliberately generous run would still clip its sign-in.
    const cfg = generatePlaywrightConfig({
      baseUrl: 'https://app.example.test',
      signIns: [{ name: 'Sign in as Admin', file: 'tests/_fixtures/admin.spec.ts', dependsOn: [] }],
      timeout: 120_000,
      fixturesTimeout: 90_000,
    })
    expect(cfg).toMatch(/timeout: 120000,/)
    expect(cfg).not.toMatch(/timeout: 90000,/)
  })

  it('falls back to the main timeout when no floor is supplied (the behavior before the floor)', () => {
    const cfg = generatePlaywrightConfig({
      baseUrl: 'https://app.example.test',
      signIns: [{ name: 'Sign in as Admin', file: 'tests/_fixtures/admin.spec.ts', dependsOn: [] }],
      timeout: 45_000,
    })
    expect(cfg).not.toMatch(/timeout: 0,/)
    expect((cfg.match(/timeout: 45000,/g) ?? []).length).toBeGreaterThanOrEqual(2)
  })
})
