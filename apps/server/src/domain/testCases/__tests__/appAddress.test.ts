/**
 * The app's address inside saved tests and plans: the matching rule, the
 * join, moving an address onto the run's, and the step rewrites both ways.
 */
import { describe, it, expect } from 'vitest'
import {
  addressesToPaths,
  appAddressesOf,
  appPathOf,
  joinAppAddress,
  pathsToAddresses,
  holdsAppAddress,
  rebaseAppAddress,
  runAppAddress,
  stepsWithAppPaths,
  stepsWithFullAddresses,
} from '../appAddress.js'
import type { IMcpStep } from '@server/db/models/mcpStep.js'

const VARIANT = 'https://site/basic/'
const DEPLOYED = 'https://dev.site/basic/'

describe('appPathOf and joinAppAddress', () => {
  it('gives back the original address when a path is joined to the address it came from', () => {
    for (const url of ['https://site/basic', 'https://site/basic/', 'https://site/basic/a/b?c=1#d', 'https://site/basic?x=1', 'https://site/basic#top']) {
      expect(joinAppAddress(appPathOf(url, [VARIANT])!, VARIANT), url).toBe(url)
    }
  })

  it("keeps the address's own path when joining, so a page never opens at the site root instead", () => {
    expect(joinAppAddress('/login', VARIANT)).toBe('https://site/basic/login')
    expect(joinAppAddress('/login', DEPLOYED)).toBe('https://dev.site/basic/login')
    expect(joinAppAddress('/', 'https://site')).toBe('https://site/')
  })

  it('adds the missing slash to a path written without one, and returns a full address as it is', () => {
    expect(joinAppAddress('login', VARIANT)).toBe('https://site/basic/login')
    expect(joinAppAddress('https://other/x', VARIANT)).toBe('https://other/x')
  })

  it('returns nothing for an address it cannot use', () => {
    expect(joinAppAddress('/a', 'nope')).toBeUndefined()
    expect(joinAppAddress('/a', 'ftp://site/')).toBeUndefined()
  })

  it("ignores the address's own query or fragment, keeping a page's own query in its path", () => {
    expect(joinAppAddress('/a', 'https://site/app/?tenant=1#x')).toBe('https://site/app/a')
    expect(appPathOf('https://site/app/login?tenant=1', ['https://site/app?tenant=1'])).toBe('/login?tenant=1')
  })
})

describe('an address that is a single page', () => {
  const WEB_FORM = 'https://www.selenium.dev/selenium/web/web-form.html'

  it('opens the page itself for a lone slash, with or without a query or fragment', () => {
    expect(joinAppAddress('', WEB_FORM)).toBe(WEB_FORM)
    expect(joinAppAddress('/', WEB_FORM)).toBe(WEB_FORM)
    expect(joinAppAddress('/?q=1', WEB_FORM)).toBe(`${WEB_FORM}?q=1`)
    expect(joinAppAddress('/#top', WEB_FORM)).toBe(`${WEB_FORM}#top`)
    expect(joinAppAddress('?q=1', WEB_FORM)).toBe(`${WEB_FORM}?q=1`)
  })

  it('still joins a longer path under it, as on a folder', () => {
    expect(joinAppAddress('/next', WEB_FORM)).toBe(`${WEB_FORM}/next`)
    expect(joinAppAddress('next', WEB_FORM)).toBe(`${WEB_FORM}/next`)
  })

  it("reads a dot and letters as a page, ignoring the address's own query", () => {
    expect(joinAppAddress('/', 'https://site/app/index.html')).toBe('https://site/app/index.html')
    expect(joinAppAddress('/', 'https://site/form.aspx?lang=en')).toBe('https://site/form.aspx')
  })

  it('reads every other address as a folder, opening what it opens today', () => {
    for (const folder of ['https://site/app/', 'https://site/app', 'https://site/v1.2', 'https://site/contact-us', 'https://site']) {
      const bare = folder.replace(/\/$/, '')
      expect(joinAppAddress('/', folder), folder).toBe(`${bare}/`)
      expect(joinAppAddress('/login', folder), folder).toBe(`${bare}/login`)
    }
  })

  it("brings a plan step that names the page back as the page, not with a slash added", () => {
    for (const page of [WEB_FORM, `${WEB_FORM}?q=1`, `${WEB_FORM}#top`]) {
      const saved = addressesToPaths(`Navigate to ${page}.`, [WEB_FORM])
      expect(saved, page).toMatch(/^Navigate to \/[?#]?/)
      expect(pathsToAddresses(saved, WEB_FORM), page).toBe(`Navigate to ${page}.`)
    }
  })
})

describe('rebaseAppAddress', () => {
  it('moves an address under the variant onto the run address', () => {
    expect(rebaseAppAddress('https://site/basic/login?next=/x', VARIANT, DEPLOYED)).toBe('https://dev.site/basic/login?next=/x')
  })

  it('leaves another site as saved', () => {
    expect(rebaseAppAddress('https://secure.login.gov/', VARIANT, DEPLOYED)).toBe('https://secure.login.gov/')
  })

  it('changes nothing on a run at the variant address, or when run twice', () => {
    expect(rebaseAppAddress('https://site/basic/a', VARIANT, VARIANT)).toBe('https://site/basic/a')
    const once = rebaseAppAddress('https://site/a', 'https://site/', 'https://site/pr-1/')
    expect(once).toBe('https://site/pr-1/a')
    expect(rebaseAppAddress(once, 'https://site/', 'https://site/pr-1/')).toBe(once)
  })
})

describe('runAppAddress', () => {
  it("is the CI deployment's address when one was sent, else the variant's", () => {
    const variant = { baseUrl: VARIANT } as never
    expect(runAppAddress({ targetUrl: DEPLOYED, variant })).toBe(DEPLOYED)
    expect(runAppAddress({ targetUrl: '  ', variant })).toBe(VARIANT)
    expect(appAddressesOf({ targetUrl: DEPLOYED, variant })).toEqual([VARIANT, DEPLOYED])
  })
})

describe('step prose', () => {
  it('saves an app address as its path, keeping sentence punctuation, and leaves other sites', () => {
    expect(addressesToPaths('Navigate to https://site/basic/login.', [VARIANT])).toBe('Navigate to /login.')
    expect(addressesToPaths('Open https://site/basic/ and sign in', [VARIANT])).toBe('Open / and sign in')
    expect(addressesToPaths('Go to https://site/basic?tab=2', [VARIANT])).toBe('Go to /?tab=2')
    expect(addressesToPaths('Sign in at https://secure.login.gov/.', [VARIANT])).toBe('Sign in at https://secure.login.gov/.')
  })

  it('shows a saved path in full under the run address', () => {
    expect(pathsToAddresses('Navigate to /login.', DEPLOYED)).toBe('Navigate to https://dev.site/basic/login.')
    expect(pathsToAddresses('Open "/employees/new" (the form)', DEPLOYED)).toBe('Open "https://dev.site/basic/employees/new" (the form)')
    expect(pathsToAddresses('Navigate to /', DEPLOYED)).toBe('Navigate to https://dev.site/basic/')
    expect(pathsToAddresses('Navigate to /.', DEPLOYED)).toBe('Navigate to https://dev.site/basic/.')
  })

  it('leaves slashes that are not paths alone', () => {
    for (const text of ['Pick and/or skip', 'Type 12/31/2026', 'Click Save / Cancel', 'Open https://other.site/a', 'See //cdn.x/y']) {
      expect(pathsToAddresses(text, DEPLOYED), text).toBe(text)
    }
  })

  it('does nothing without a usable run address', () => {
    expect(pathsToAddresses('Navigate to /login', undefined)).toBe('Navigate to /login')
  })
})

describe('plan steps', () => {
  const steps: IMcpStep[] = [
    {
      perform: 'Navigate to https://site/basic/login',
      expect: [
        { kind: 'url_matches', pattern: 'https://site/basic/home' },
        { kind: 'freeform', text: 'the page shows https://site/basic/help' },
        { kind: 'text_equals', target: 'the link', value: 'https://site/basic/help' },
        { kind: 'url_equals', value: 'https://site/basic/search?query=laptops' },
        { kind: 'url_param_equals', param: 'returnTo', value: 'https://site/basic/help' },
      ],
    },
    { perform: 'Click Save', expect: [{ kind: 'visible', target: 'the toast', value: true }] },
  ]

  it('saves the action, free-text checks and URL checks as paths, and leaves page text alone', () => {
    const saved = stepsWithAppPaths(steps, [VARIANT])
    expect(saved[0].perform).toBe('Navigate to /login')
    expect(saved[0].expect[0]).toEqual({ kind: 'url_matches', pattern: '/home' })
    expect(saved[0].expect[1]).toEqual({ kind: 'freeform', text: 'the page shows /help' })
    expect(saved[0].expect[2]).toEqual(steps[0].expect[2])
    expect(saved[0].expect[3]).toEqual({ kind: 'url_equals', value: '/search?query=laptops' })
    // What a URL parameter holds is never an address of the app to save.
    expect(saved[0].expect[4]).toBe(steps[0].expect[4])
    expect(saved[1]).toBe(steps[1])
  })

  it('shows what a step opens and a whole address in full under the run address, without changing the saved ones', () => {
    const saved = stepsWithAppPaths(steps, [VARIANT])
    const shown = stepsWithFullAddresses(saved, DEPLOYED)
    expect(shown[0].perform).toBe('Navigate to https://dev.site/basic/login')
    expect(shown[0].expect[0]).toEqual({ kind: 'url_matches', pattern: '/home' })
    expect(shown[0].expect[3]).toEqual({ kind: 'url_equals', value: 'https://dev.site/basic/search?query=laptops' })
    expect(shown[0].expect[4]).toEqual(steps[0].expect[4])
    expect(saved[0].perform).toBe('Navigate to /login')
  })
})

describe('a pattern, which is not an address', () => {
  const step = (expect: IMcpStep['expect'][number]) => [{ perform: 'Click Search', expect: [expect] }] as IMcpStep[]

  it.each(['/search', '/search(\\?|$)', '(/a|/b)', '^/search$', '/', '/search?', '/search.*q=1'])('is shown exactly as saved: %s', (pattern) => {
    expect(stepsWithFullAddresses(step({ kind: 'url_matches', pattern }), DEPLOYED)).toEqual(step({ kind: 'url_matches', pattern }))
  })

  it.each([
    'The address matches the pattern "/search(\\?|$)"',
    'The page is at /login',
    'The address is not /search?query=laptops',
  ])('nor is a check in plain words: %s', (text) => {
    expect(stepsWithFullAddresses(step({ kind: 'freeform', text }), DEPLOYED)).toEqual(step({ kind: 'freeform', text }))
  })

  it('is saved without the address, an anchor kept: the path from its start', () => {
    const saved = (pattern: string) => (stepsWithAppPaths(step({ kind: 'url_matches', pattern }), [VARIANT])[0]!.expect[0] as { pattern: string }).pattern
    expect(saved('https://site/basic/search(\\?|$)')).toBe('/search(\\?|$)')
    expect(saved('^https://site/basic/search$')).toBe('^/search$')
  })
})

describe('holdsAppAddress', () => {
  const holds = (text: string, addresses: Array<string | undefined> = ['https://site.example:8443/basic/']) => holdsAppAddress(text, addresses)

  it.each([
    'https://site.example:8443/basic/x', 'http://site.example:8443/basic', '//site.example:8443/basic?x=1', 'site.example:8443/basic#top',
    'https://login.example/?returnTo=https://site.example:8443/basic/x', 'SITE.example:8443/basic',
    'https://site.example:8443/other?next=https://site.example:8443/basic/x',
  ])('finds it, with its scheme or without: %s', (text) => {
    expect(holds(text)).toBe(true)
  })

  it.each([
    'https://site.example/basic', 'https://site.example:8443/basic-old', 'https://site.example:8443/Basic', 'https://www.site.example:8443/basic',
    '/site.example:8443/basic', 'at site.example:8443/basic', '/basic/x', '',
  ])('leaves what is not it: %s', (text) => {
    expect(holds(text)).toBe(false)
  })

  it('reads either address, and none that is not one', () => {
    expect(holds('https://b.example/x', ['https://a.example', 'https://b.example'])).toBe(true)
    expect(holds('https://b.example/x', [undefined, '', 'not an address'])).toBe(false)
  })
})
