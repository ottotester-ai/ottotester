/**
 * The run's address in the test process: `appUrl` in `tests/app.ts`, and
 * the one rule for sign-in addresses on a CI run whose address is not the
 * variant's (criteria 6 and 7).
 *
 * `appUrl` is tested as emitted: `APP_URL_HELPER_SOURCE` is written to a
 * file and imported, then compared with the server's `joinAppAddress`, which
 * it repeats because a test process can't import server code.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  APP_URL_ENV,
  APP_URL_HELPER_SOURCE,
  applyFixtureLoginUrls,
  applySignInRoutePlans,
  composeCredentialEnv,
  getEnvKey,
} from '../runtime.js'
import { joinAppAddress } from '@server/domain/testCases/appAddress.js'
import type { ICredential } from '@server/db/models/TestData.js'
import type { RecordedSignInNavigation } from '@server/types/index.js'

const VARIANT = 'https://site/basic/'
const DEPLOYED = 'https://dev.site/basic/'
const ON_DEPLOYMENT = { variant: VARIANT, run: DEPLOYED }

const here = path.dirname(fileURLToPath(import.meta.url))
const generatedPath = path.join(here, '__generated_app_helper.ts')
let appUrl: { (p: string): string; (p: RegExp): RegExp }

beforeAll(async () => {
  fs.writeFileSync(generatedPath, APP_URL_HELPER_SOURCE, 'utf-8')
  appUrl = (await import(pathToFileURL(generatedPath).href)).appUrl
})

afterAll(() => {
  fs.rmSync(generatedPath, { force: true })
  delete process.env[APP_URL_ENV]
})

describe('appUrl of a pattern', () => {
  const at = (address: string, pattern: RegExp) => {
    process.env[APP_URL_ENV] = address
    return appUrl(pattern)
  }

  it('is the pattern under the run address, its anchor and flags kept', () => {
    const search = at('https://dev.example/app/', /^\/search(\?|$)/)
    for (const url of ['https://dev.example/app/search', 'https://dev.example/app/search?q=1']) expect(search.test(url), url).toBe(true)
    for (const url of ['https://dev.example/search', 'https://dev.example/app/searches', 'https://devXexample/app/search', 'https://login.example/?to=https://dev.example/app/search', 'https://devXexample/app/search?q=1']) {
      expect(search.test(url), url).toBe(false)
    }
    expect(at('https://dev.example/app/', /\/Search/i).test('https://dev.example/app/search/x')).toBe(true)
    expect(at('https://dev.example/app/', /\/search/).test('https://login.example/?to=https://dev.example/app/search')).toBe(true)
    expect(at('https://dev.example/app/', /\/a/gi).flags).toBe('gi')
  })

  it('puts every alternative under the address', () => {
    const either = at('https://dev.example', /\/a|\/b/)
    for (const path of ['/a', '/b']) {
      expect(either.test(`https://dev.example${path}`)).toBe(true)
      expect(either.test(`https://other.example${path}`)).toBe(false)
    }
    const anchored = at('https://dev.example', /^\/a|\/b/)
    expect(anchored.test('https://dev.example/b')).toBe(true)
    expect(anchored.test('https://other.example/b')).toBe(false)
  })

  it('takes an address with a port, a page for an address, and any pattern the rewrite leaves', () => {
    expect(at('http://localhost:3000', /\/x$/).test('http://localhost:3000/x')).toBe(true)
    expect(at('http://localhost:3000', /\/x$/).test('http://localhost:30000/x')).toBe(false)
    expect(at('https://dev.example/web/form.html', /(\?|$)/).test('https://dev.example/web/form.html?q=1')).toBe(true)
    expect(at('https://dev.example/app', /(?:)/).test('https://dev.example/app/x')).toBe(true)
    expect(at('https://dev.example/app', /^$/).test('https://dev.example/app')).toBe(true)
    expect(at('https://dev.example/a+b(c)/', /\/x/).test('https://dev.example/a+b(c)/x')).toBe(true)
    expect(at('https://dev.example/', /\/d+$/u).test('https://dev.example/ddd')).toBe(true)
  })

  it('says so when the address is missing', () => {
    delete process.env[APP_URL_ENV]
    expect(() => appUrl(/\/x/)).toThrow(`${APP_URL_ENV} is not set`)
  })
})

describe('appUrl in tests/app.ts', () => {
  it('opens the path under the run address, keeping its path (criterion 6)', () => {
    process.env[APP_URL_ENV] = DEPLOYED
    expect(appUrl('/login')).toBe('https://dev.site/basic/login')
  })

  it('opens an address that is a single page as that page, with no slash added', () => {
    process.env[APP_URL_ENV] = 'https://www.selenium.dev/selenium/web/web-form.html'
    expect(appUrl('/')).toBe('https://www.selenium.dev/selenium/web/web-form.html')
    expect(appUrl('/?q=1')).toBe('https://www.selenium.dev/selenium/web/web-form.html?q=1')
  })

  it('joins every path exactly as the server does', () => {
    const pages = ['https://www.selenium.dev/selenium/web/web-form.html', 'https://site/web/form.html', 'https://site/app/index.html', 'https://site/form.aspx?lang=en']
    const folders = ['https://site/app/', 'https://site/app', 'https://site/v1.2', 'https://site/contact-us']
    for (const address of [VARIANT, 'https://site/basic', 'https://site/', 'http://localhost:3000', 'https://site/app/?tenant=1#x', ...pages, ...folders]) {
      process.env[APP_URL_ENV] = address
      for (const p of ['', '/', '/login', '/a/b?c=1#d', '?x=1', '#top', '/?x=1', '/#top', 'login', 'https://other/x']) {
        expect(appUrl(p), `${address} + ${p}`).toBe(joinAppAddress(p, address))
      }
    }
  })

  it('fails in plain words when the address is missing or not a web address', () => {
    delete process.env[APP_URL_ENV]
    expect(() => appUrl('/login')).toThrow(`${APP_URL_ENV} is not set`)
    process.env[APP_URL_ENV] = 'not an address'
    expect(() => appUrl('/login')).toThrow('is not a web address')
  })
})

const LOGIN_KEY = getEnvKey('Applicant', 'LOGIN_URL')
const PLAN_KEY = getEnvKey('Applicant', 'SIGNIN_PLAN')

function cred(loginUrl: string, source: 'operator' | 'discovered' = 'operator'): ICredential {
  return {
    roles: ['Applicant'],
    steps: [{ name: 's', method: 'basic', username: 'a', password: 'b', loginUrl, loginUrlSource: source }],
  } as unknown as ICredential
}

function recording(): RecordedSignInNavigation {
  return {
    recordingId: 'rec-1',
    startUrl: 'https://site/basic/welcome',
    landingUrl: 'https://site/basic/home',
    steps: [{ action: 'click', locator: { type: 'role', role: 'link', name: 'Sign in' } }],
    providerKey: 'loginGov',
    capturedAt: new Date('2026-07-29T12:00:00Z'),
    schemaVersion: 1,
  }
}

describe('sign-in addresses on a CI run at another address (criterion 7)', () => {
  it('opens a typed sign-in page under the run address', () => {
    expect(composeCredentialEnv([cred('https://site/basic/login')], ON_DEPLOYMENT)[LOGIN_KEY]).toBe('https://dev.site/basic/login')
  })

  it('opens a discovered sign-in page under the run address, and a typed one still wins', () => {
    const plans = [{ role: 'Applicant', signInEntryUrl: 'https://site/basic/api/auth/login' }]
    expect(applyFixtureLoginUrls({}, plans, ON_DEPLOYMENT)[LOGIN_KEY]).toBe('https://dev.site/basic/api/auth/login')
    const typed = { [LOGIN_KEY]: 'https://typed.example/' }
    expect(applyFixtureLoginUrls(typed, plans, ON_DEPLOYMENT)[LOGIN_KEY]).toBe('https://typed.example/')
  })

  it("moves the plan's address and the recording's start and landing pages, keeping the recording's id", () => {
    const env: Record<string, string> = {}
    applySignInRoutePlans(
      env,
      [cred('https://site/basic/login')],
      [{ role: 'Applicant', sourceLibraryId: 'loginGov', signInNavigation: recording() }],
      undefined,
      ON_DEPLOYMENT,
    )
    const plan = JSON.parse(env[PLAN_KEY])
    expect(plan.routes[0]).toMatchObject({ type: 'address', source: 'operator', url: 'https://dev.site/basic/login' })
    expect(plan.routes[1].recordingId).toBe('rec-1')
    expect(plan.routes[1].recording.startUrl).toBe('https://dev.site/basic/welcome')
    expect(plan.routes[1].recording.landingUrl).toBe('https://dev.site/basic/home')
  })

  it('leaves an address on another site as saved', () => {
    expect(composeCredentialEnv([cred('https://secure.login.gov/')], ON_DEPLOYMENT)[LOGIN_KEY]).toBe('https://secure.login.gov/')
  })

  it('changes nothing on a run at the variant address, or without addresses', () => {
    expect(composeCredentialEnv([cred('https://site/basic/login')], { variant: VARIANT, run: VARIANT })[LOGIN_KEY]).toBe('https://site/basic/login')
    expect(composeCredentialEnv([cred('https://site/basic/login')])[LOGIN_KEY]).toBe('https://site/basic/login')
  })
})
