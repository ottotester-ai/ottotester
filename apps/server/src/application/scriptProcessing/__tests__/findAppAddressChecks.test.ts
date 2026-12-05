/**
 * The app's own address left in a check on the page's address: what the
 * writer's check and the healer's edit guard refuse, and what they don't.
 */
import { describe, expect, it } from 'vitest'
import { describeAppAddressCheck, findAppAddressChecks, relativizeAppAddresses } from '../sanitizeGotoUrls.js'

const APP = ['https://site.example/basic/', 'https://dev.site.example']
const spec = (body: string, before = '') => `import { test, expect } from '@playwright/test'
${before}
test('a search', async ({ page }) => {
${body}
})
`
const found = (body: string, before?: string) => findAppAddressChecks(spec(body, before), APP)

describe('findAppAddressChecks', () => {
  it.each([
    ['no scheme', String.raw`await expect(page).toHaveURL(/site\.example\/basic\/search/)`],
    ['no scheme, after any text', String.raw`await expect(page).toHaveURL(/.*site\.example\/basic\/search/)`],
    ['either scheme', String.raw`await page.waitForURL(/https?:\/\/site\.example\/basic\//)`],
    ["the run's address", String.raw`await expect(page).toHaveURL(/dev\.site\.example\/x/)`],
    ['inside a parameter', String.raw`await expect(page).toHaveURL(/returnTo=https:\/\/site\.example\/basic\/x/)`],
    ['inside a parameter, encoded', "await expect(page).toHaveURL('https://login.example/?returnTo=https%3A%2F%2Fsite.example%2Fbasic%2Fx')"],
    ['an alternative', String.raw`await expect(page).toHaveURL(/https:\/\/site\.example\/basic\/a|\/b/)`],
    ['a group that ends between the host and the path', String.raw`await expect(page).toHaveURL(/(?:https:\/\/site\.example)\/basic\/search/)`],
    ['a group for each part', String.raw`await expect(page).toHaveURL(/^(https:\/\/)(?<host>site\.example)(\/basic)\/search/)`],
    ['a group with no scheme', String.raw`await expect(page).toHaveURL(/(?:site\.example\/basic)\/search/)`],
    ['one alternative of a group', String.raw`await expect(page).toHaveURL(/(https:\/\/other|https:\/\/site\.example)\/(old|basic)\/search/)`],
    ['a group that may be left out', String.raw`await expect(page).toHaveURL(/https:\/\/site\.example(?::443)?\/basic\/search/)`],
    ['a group that may be there', String.raw`await expect(page).toHaveURL(/https:\/\/site\.example(\/basic)*?\/search/)`],
    ['a character that may be left out', String.raw`await expect(page).toHaveURL(/https:\/\/site\.example\/?\/basic\/search/)`],
    ['a set of one character', String.raw`await expect(page).toHaveURL(/https:[/]{2}site[.]example[\/]basic/)`],
    ['a look-ahead', String.raw`await expect(page).toHaveURL(/^(?!.*site\.example\/basic\/login)/)`],
    ['more ways than are read, in one piece', String.raw`await expect(page).toHaveURL(/a?b?c?d?e?f?g?(x|y)(site)?\/\/site\.example\/basic/)`],
    ['text given to RegExp', String.raw`await expect(page).toHaveURL(new RegExp('site\\.example/basic'))`],
    ['a template', 'await expect(page).toHaveURL(`//site.example/basic/${id}`)'],
    ['a comparison on page.url()', "expect(page.url()).toContain('site.example/basic')"],
    ['page.url() itself asked', "expect(page.url().includes('site.example/basic')).toBe(true)"],
    ['a poll', "await expect.poll(() => page.url()).toContain('//site.example/basic')"],
    ['expectUrl', String.raw`await expectUrl(page, { matches: /site\.example\/basic\/search/ })`],
    ['a parameter given to expectUrl', "await expectUrl(page, { params: { returnTo: 'https://site.example/basic/x' } })"],
  ])('finds %s', (_what, check) => {
    const hits = found(`  ${check}`)
    expect(hits).toHaveLength(1)
    expect(hits[0]!.negative).toBe(false)
    expect(describeAppAddressCheck(hits[0]!)).toContain('the test fails at any other address')
  })

  it.each([
    ['not.toHaveURL', String.raw`await expect(page).not.toHaveURL(/site\.example\/basic\/login/)`],
    ['not.toContain on page.url()', "expect(page.url()).not.toContain('site.example/basic')"],
    ['expected false', "expect(page.url().includes('site.example/basic')).toBe(false)"],
    ['toBeFalsy', "expect(page.url().includes('site.example/basic')).toBeFalsy()"],
  ])('finds a check of what the address is NOT: %s', (_what, check) => {
    const hits = found(`  ${check}`)
    expect(hits).toMatchObject([{ negative: true }])
    expect(describeAppAddressCheck(hits[0]!)).toContain('passes at any other address whatever the app does')
  })

  it('follows a name to the pattern it holds', () => {
    expect(found(String.raw`  await expect(page).toHaveURL(SEARCH)`, String.raw`const SEARCH = /site\.example\/basic\/search/`)).toHaveLength(1)
  })

  it.each([
    ['a part of the path', String.raw`await expect(page).toHaveURL(/\/basic\/search/)`],
    ['appUrl', "await expect(page).toHaveURL(appUrl('/search'))"],
    ['a pattern under appUrl', String.raw`await expect(page).toHaveURL(appUrl(/\/search/))`],
    ['another page of the same host', String.raw`await expect(page).toHaveURL(/site\.example\/other/)`],
    ['a group that ends between the host and another path', String.raw`await expect(page).toHaveURL(/(?:https:\/\/site\.example)\/other/)`],
    ['alternatives none of which is the path', String.raw`await expect(page).toHaveURL(/https:\/\/site\.example(?:\/other|\/basic-old)\//)`],
    ['a path after another one', String.raw`await expect(page).toHaveURL(/https:\/\/site\.example(\/other)\/basic/)`],
    ['a look-ahead beside a path', String.raw`await expect(page).toHaveURL(/https:\/\/site\.example(?=\/other)\/basic/)`],
    ['a set that is not one character', String.raw`await expect(page).toHaveURL(/https:\/\/site[^.]example\/basic|https:\/\/site[\w]example\/basic|https:\/\/site[^]example\/basic/)`],
    ['a longer path', String.raw`await expect(page).toHaveURL(/site\.example\/basic-old/)`],
    ['a host that ends the same', String.raw`await expect(page).toHaveURL(/www\.site\.example\/basic/)`],
    ['a host that starts the same', String.raw`await expect(page).toHaveURL(/site\.example\.org\/basic/)`],
    ['another port', String.raw`await expect(page).toHaveURL(/site\.example:8443\/basic/)`],
    ['another site', String.raw`await expect(page).toHaveURL(/login\.example\/oauth/)`],
    ["a link's address", String.raw`await expect(page.getByRole('link')).toHaveAttribute('href', /site\.example\/basic\/help/)`],
    ['page text', "await expect(page.getByRole('main')).toContainText('site.example/basic')"],
    ["a response's address", "expect(response.url()).toContain('site.example/basic')"],
    ['a comment', String.raw`// await expect(page).toHaveURL(/site\.example\/basic\/search/)`],
  ])('leaves %s', (_what, check) => {
    expect(found(`  ${check}`)).toEqual([])
  })

  it('reads a hook as no test body, and no address as nothing to find', () => {
    expect(findAppAddressChecks(`test.afterEach(async ({ page }) => {\n  await expect(page).toHaveURL(/site\\.example\\/basic/)\n})\n`, APP)).toEqual([])
    expect(findAppAddressChecks(spec(String.raw`  await expect(page).toHaveURL(/site\.example\/basic/)`), [undefined, ''])).toEqual([])
  })

  it('needs a host that looks like one where no // comes before it', () => {
    const web = (check: string) => findAppAddressChecks(spec(`  ${check}`), ['http://web/'])
    expect(web(String.raw`await expect(page).toHaveURL(/web\/form/)`)).toEqual([])
    expect(web(String.raw`await expect(page).toHaveURL(/\/web\/form/)`)).toEqual([])
    expect(web(String.raw`await expect(page).toHaveURL(/https?:\/\/web\/form/)`)).toHaveLength(1)
    expect(findAppAddressChecks(spec(String.raw`  await expect(page).toHaveURL(/localhost\/form/)`), ['http://localhost'])).toHaveLength(1)
  })

  it('finds nothing once the rewrite has had its turn, where the rewrite can say it exactly', () => {
    const code = spec([
      String.raw`  await expect(page).toHaveURL(/https:\/\/site\.example\/basic\/search(\?|$)/)`,
      String.raw`  await expect(page).not.toHaveURL(/^https:\/\/dev\.site\.example\/login/)`,
      "  await expect(page).toHaveURL('https://site.example/basic/search')",
    ].join('\n'))
    expect(findAppAddressChecks(code, APP)).toHaveLength(3)
    expect(findAppAddressChecks(relativizeAppAddresses(code, APP).code, APP)).toEqual([])
  })

  it('shows a long one shortened, with the forms to use', () => {
    const line = describeAppAddressCheck({ literal: `/${'a'.repeat(300)}/`, negative: false })
    expect(line.length).toBeLessThan(420)
    expect(line).toContain(String.raw`appUrl(/\/search/)`)
  })
})
