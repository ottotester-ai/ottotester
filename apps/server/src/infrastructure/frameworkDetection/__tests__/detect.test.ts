/**
 * The framework detector's own signatures, against pages shaped like each
 * framework's real output (`pages.ts`), with the real detector: no mocks.
 */
import { describe, expect, it } from 'vitest'
import {
  detectTechnologies,
  detectTechnologiesInBundle,
  joinedDisplayNames,
  mergeDetections,
} from '../index.js'
import { SAMPLE_PAGES } from './pages.js'

const detect = (html: string, headers: Record<string, string> = {}) =>
  detectTechnologies({ url: 'https://example.test/', html, headers }).map(t => t.displayName)

describe('detectTechnologies', () => {
  it.each(SAMPLE_PAGES.map(p => [p.name, p] as const))('%s', (_name, page) => {
    expect(detect(page.html, page.headers)).toEqual(page.expected)
  })

  it('reads a header whatever case its name arrives in', () => {
    expect(detect('<p>hi</p>', { 'X-Powered-By': 'Next.js' })).toEqual(['Next.js'])
    expect(detect('<p>hi</p>', { 'Set-Cookie': 'laravel_session=abc; path=/' })).toEqual(['Laravel'])
  })

  it('finds a cookie inside a joined set-cookie header', () => {
    expect(detect('<p>hi</p>', { 'set-cookie': 'a=1; expires=Wed, 01 Dec 2027 10:00:00 GMT, laravel_session=2' })).toEqual(['Laravel'])
  })

  it('does not take a word on the page for the framework', () => {
    // Prose naming a framework is not the framework.
    expect(detect('<p>We moved from Angular and React to Django, and use Tailwind and Bootstrap.</p>')).toEqual([])
  })

  it('gives every detection full confidence and a category', () => {
    const [tech] = detectTechnologies({ url: 'https://example.test/', html: '<app-root ng-version="18.0.0"></app-root>', headers: {} })
    expect(tech).toEqual({
      slug: 'angular',
      displayName: 'Angular',
      confidence: 100,
      categories: [{ slug: 'javascript-frameworks', name: 'JavaScript frameworks' }],
    })
  })
})

describe('detectTechnologiesInBundle', () => {
  it('finds each framework by a name the minifier cannot rename', () => {
    const bundle = [
      'window.__REACT_DEVTOOLS_GLOBAL_HOOK__',
      'const e=["ng-version"]',
      '__vite__mapDeps([0,1])',
      'n.style.setProperty("--tw-ring-offset-width","0px")',
      '{name:"MuiButton"}',
    ].join(';')
    expect(detectTechnologiesInBundle(bundle).map(t => t.displayName)).toEqual(['React', 'Angular', 'Material UI', 'Tailwind CSS', 'Vite'])
  })

  it('finds nothing in a bundle with no signature', () => {
    expect(detectTechnologiesInBundle('function useState(){};console.log("hello")')).toEqual([])
  })
})

describe('mergeDetections and joinedDisplayNames', () => {
  it('keeps one entry per framework, in order, and joins the names', () => {
    const page = detectTechnologies({ url: 'https://example.test/', html: '<div data-v-3f1e2a7b></div>', headers: {} })
    const bundle = detectTechnologiesInBundle('__VUE__;window.__REACT_DEVTOOLS_GLOBAL_HOOK__')
    expect(joinedDisplayNames(mergeDetections(page, bundle))).toBe('Vue.js, React')
  })
})
