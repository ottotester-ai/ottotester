/**
 * The app's shape, held to a closed set.
 *
 * The rule this file exists for is the last one: whatever a scanner
 * writes into `IScanResult.framework`, nothing but a value from the
 * published enumeration can come out. That string is built from a
 * third-party ruleset with about three thousand technologies in it, so
 * "no free text reaches the record" cannot be checked by reading the
 * mapping.
 */
import { describe, it, expect } from 'vitest'
import {
  APP_FRAMEWORKS,
  AUTH_TYPES,
  TEST_COUNT_BANDS,
  toAppShape,
  toAuthType,
  toFrameworks,
  toTestCountBand,
  type ScanFacts,
} from '../appShape.js'

/** A scanned app with nothing remarkable about it, so a case can say
 * only what it is about. */
const scanned = (over: Partial<ScanFacts> = {}): ScanFacts => ({
  renderingType: 'server-rendered',
  ...over,
})

describe('the framework families', () => {
  it.each([
    ['React', ['react']],
    ['Angular', ['angular']],
    ['AngularJS', ['angular']],
    ['Vue.js', ['vue']],
    ['Svelte', ['svelte']],
    ['jQuery', ['jquery']],
    ['Next.js', ['next-js']],
  ])('reads the plain display name: %s', (framework, expected) => {
    expect(toFrameworks(framework)).toEqual(expected)
  })

  it('counts a meta-framework as the thing it is built on', () => {
    // Inherited from frameworkRules.ts rather than decided here: a Nuxt
    // app tests like a Vue app, and SvelteKit like Svelte.
    expect(toFrameworks('Nuxt.js')).toEqual(['vue'])
    expect(toFrameworks('SvelteKit')).toEqual(['svelte'])
  })

  it('reports Next.js and React together, which is what the detector sees', () => {
    // Next.js is React underneath and the detector can name both. The
    // contract allows both, and dropping one would be a guess.
    expect(toFrameworks('Next.js, React, Tailwind CSS')).toEqual(['react', 'next-js'])
  })

  it('does not read React out of Preact', () => {
    // The one substring that would be wrong. Preact is not React, and a
    // careless \breact\b is the way it gets called React anyway.
    expect(toFrameworks('Preact')).toEqual(['other'])
  })

  it('finds a family inside a real joined list', () => {
    // The shape the scanner actually writes: the framework first, then
    // whatever else fired.
    expect(toFrameworks('Next.js, USWDS')).toEqual(['next-js'])
    expect(toFrameworks('Angular, Tailwind CSS, Material UI')).toEqual(['angular'])
  })

  it('says nothing when the scan found nothing', () => {
    // Empty is not `other`. Empty means the scan saw nothing or never
    // ran; `other` means it saw something real that has no family here.
    for (const v of [undefined, '', '   ']) expect(toFrameworks(v)).toEqual([])
  })

  it('says other only when something was found and no family explains it', () => {
    expect(toFrameworks('USWDS')).toEqual(['other'])
    expect(toFrameworks('Ruby on Rails, Bootstrap')).toEqual(['other'])
  })

  it.each([
    'Apache HTTP Server, HSTS, UNIX',
    'HSTS, Nginx, Ubuntu',
    'HTTP/3, Sucuri',
    'HSTS, Nginx',
  ])('says nothing when the scan found only infrastructure: %s', (real) => {
    // Every one of these is a real row in this install. Before the
    // not-a-framework list they all reported `other`, which would have
    // filled the bucket meant for Ember and Rails apps with Nginx.
    expect(toFrameworks(real)).toEqual([])
  })

  it('ignores a build tool, which is about the app and silent on the family', () => {
    // Webpack and Vite are genuinely the app's, and neither says whether
    // it is React or Vue, which is the only question here.
    expect(toFrameworks('Webpack')).toEqual([])
    expect(toFrameworks('Vite')).toEqual([])
  })

  it.each([
    ['HSTS, Next.js, React, Webpack', ['react', 'next-js']],
    ['Cloudflare, HTTP/3, Next.js, React, Webpack', ['react', 'next-js']],
    ['React', ['react']],
    ['', []],
  ])('reads the real row %s as %s', (real, expected) => {
    // The rest of this install's distinct values, so the mapping is
    // pinned to rows rather than to the ruleset's documentation.
    expect(toFrameworks(real)).toEqual(expected)
  })

  it('does not add other to a list that already names a family', () => {
    // The rule that keeps `other` worth having. Real scans always list a
    // CSS library and a web server beside the framework, so an `other`
    // that fired on any unmapped technology would be on nearly every
    // record and would mean nothing.
    expect(toFrameworks('React, Bootstrap, Nginx, Google Analytics')).toEqual(['react'])
  })

  it('never returns more than the receiver accepts', () => {
    const all = 'React, Angular, Vue.js, Svelte, Next.js, jQuery'
    expect(toFrameworks(all)).toHaveLength(5)
    expect(toFrameworks(all)).toEqual(['react', 'angular', 'vue', 'svelte', 'next-js'])
  })
})

describe('how people sign in', () => {
  it('is single sign-on when the page redirected off-origin', () => {
    const s = scanned({ authCandidates: [{ source: 'redirect' }] })
    expect(toAuthType(s)).toBe('sso')
  })

  it('is single sign-on when a run confirmed a helper', () => {
    expect(toAuthType(scanned({ authCandidates: [{ source: 'planner' }] }))).toBe('sso')
  })

  it('is a form when the app has its own password field', () => {
    expect(toAuthType(scanned({ authFields: ['username', 'password'] }))).toBe('form')
  })

  it('is single sign-on for an off-origin link with no local form', () => {
    expect(toAuthType(scanned({ authCandidates: [{ source: 'href' }] }))).toBe('sso')
  })

  it('is a form when a social link sits beside a real form', () => {
    // The precedence that matters. A "sign in with a social account"
    // anchor next to a username and password is an extra door on a form
    // app, not a single-sign-on app.
    const s = scanned({ authFields: ['username', 'password'], authCandidates: [{ source: 'href' }] })
    expect(toAuthType(s)).toBe('form')
  })

  it('is still single sign-on when a redirect happened despite a local form', () => {
    // A redirect is not a door the user may choose. The page went
    // somewhere else, so that is where signing in happens.
    const s = scanned({
      authFields: ['username', 'password'],
      authCandidates: [{ source: 'redirect' }],
    })
    expect(toAuthType(s)).toBe('sso')
  })

  it('is other when something gates the page and nothing explains it', () => {
    expect(toAuthType(scanned({ authFields: ['email', 'confirm'], authRequired: true }))).toBe('other')
  })

  it('is none only for an app somebody actually looked at', () => {
    expect(toAuthType(scanned())).toBe('none')
    expect(toAuthType(scanned({ authRequired: false }))).toBe('none')
  })

  it("is other, not none, when the scan couldn't tell and saw nothing", () => {
    // `none` claims the app has no sign-in. A scan whose page may be
    // incomplete can't make that claim.
    expect(toAuthType(scanned({ authRequired: null }))).toBe('other')
  })

  it("still lets what the scan saw decide when it couldn't tell", () => {
    // `null` only replaces the last fallback. It never throws away a
    // password field or a redirect the scan did observe.
    expect(toAuthType(scanned({ authRequired: null, authFields: ['password'] }))).toBe('form')
    expect(toAuthType(scanned({ authRequired: null, authCandidates: [{ source: 'redirect' }] }))).toBe('sso')
    expect(toAuthType(scanned({ authRequired: null, authCandidates: [{ source: 'href' }] }))).toBe('sso')
  })

  it('is other for a variant that was never scanned', () => {
    // `none` claims an app has no sign-in. That claim cannot be made
    // about an app nobody looked at, so the unknowns go in the bucket
    // that already means "cannot name this".
    expect(toAuthType(null)).toBe('other')
    expect(toAuthType(undefined)).toBe('other')
    expect(toAuthType({})).toBe('other')
    expect(toAuthType({ renderingType: '' })).toBe('other')
  })
})

describe('the test-count band', () => {
  it.each([
    [0, '0'],
    [1, '1-10'],
    [10, '1-10'],
    [11, '10-50'],
    [50, '10-50'],
    [51, '50-100'],
    [100, '50-100'],
    [101, '100-500'],
    [500, '100-500'],
    [501, '500+'],
    [12000, '500+'],
  ])('puts %i in %s', (n, band) => {
    expect(toTestCountBand(n)).toBe(band)
  })

  it('puts the shared edge in the lower band', () => {
    // The labels overlap, so the rule has to be stated somewhere a test
    // can check: each band's upper number belongs to that band.
    expect(toTestCountBand(10)).toBe('1-10')
    expect(toTestCountBand(50)).toBe('10-50')
    expect(toTestCountBand(100)).toBe('50-100')
    expect(toTestCountBand(500)).toBe('100-500')
  })

  it('does not throw on a count that cannot be real', () => {
    for (const n of [-1, Number.NaN, Number.POSITIVE_INFINITY * 0]) {
      expect(toTestCountBand(n)).toBe('0')
    }
  })
})

describe('the whole field', () => {
  it('describes a scanned app', () => {
    const shape = toAppShape(
      {
        framework: 'Next.js, React, Tailwind CSS',
        renderingType: 'spa',
        authFields: ['username', 'password'],
      },
      37,
    )
    expect(shape).toEqual({
      frameworks: ['react', 'next-js'],
      spa: true,
      authType: 'form',
      testCountBand: '10-50',
    })
  })

  it('describes a variant nobody scanned without claiming anything', () => {
    expect(toAppShape(null, 0)).toEqual({
      frameworks: [],
      spa: false,
      authType: 'other',
      testCountBand: '0',
    })
  })
})

describe('no free text can reach the record', () => {
  // The framework string is built from a ruleset with about
  // three thousand technologies in it, and an install can be running any
  // of them, so the guarantee cannot be checked by reading the mapping.
  const JUNK = [
    'AcmeCorp Internal Framework v3',
    'patent-search-portal',
    'https://login.example.gov/oauth2/authorize?tenant=acme',
    'Wordpress, PHP 8.1, Apache 2.4.52',
    '<script>alert(1)</script>',
    'React'.repeat(500),
    '你好, Ember.js',
    ',,,',
    '   ',
    'other',
    'null',
  ]

  it.each(JUNK)('produces only published values for: %s', (framework) => {
    const shape = toAppShape(
      {
        framework,
        renderingType: framework,
        authFields: [framework],
        authCandidates: [{ source: framework as 'href' }],
      },
      Number.parseInt(framework, 10),
    )
    for (const f of shape.frameworks) expect(APP_FRAMEWORKS).toContain(f)
    expect(AUTH_TYPES).toContain(shape.authType)
    expect(TEST_COUNT_BANDS).toContain(shape.testCountBand)
    expect(typeof shape.spa).toBe('boolean')
  })

  it('never carries the scanned string through to a value', () => {
    const secret = 'acme-internal-patent-portal'
    const shape = toAppShape({ framework: secret, renderingType: secret }, 5)
    expect(JSON.stringify(shape)).not.toContain(secret)
  })

  it('holds an unrecognized sign-in source to the closed set', () => {
    // The one field where a value arrives from a row rather than from a
    // detector, so a schema that gains a fourth source cannot leak it.
    const shape = toAppShape(
      { renderingType: 'spa', authCandidates: [{ source: 'something-new' as 'href' }] },
      1,
    )
    expect(AUTH_TYPES).toContain(shape.authType)
  })
})
