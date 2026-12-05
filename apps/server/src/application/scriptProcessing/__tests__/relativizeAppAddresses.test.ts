/**
 * `relativizeAppAddresses`: a saved test names pages of the app by path, as
 * `appUrl('<path>')`, so the run supplies the address. These pin the
 * matching rule (exact scheme, host and port, then a path boundary), which
 * strings are read (code only, never comments), the places a string is left
 * alone, and the same for a regular expression that holds the address.
 */
import { describe, it, expect } from 'vitest'
import { relativizeAppAddresses } from '../sanitizeGotoUrls.js'

const VARIANT = 'https://site/basic/'
const rel = (src: string, addresses: Array<string | undefined> = [VARIANT]) => relativizeAppAddresses(src, addresses)

describe('which addresses count as the app', () => {
  it('keeps the path, query and fragment after the address exactly as written', () => {
    expect(rel("page.goto('https://site/basic/search?q=a%20b#top')").code).toBe("page.goto(appUrl('/search?q=a%20b#top'))")
  })

  it('treats the address with or without its trailing slash as the same address', () => {
    expect(rel("goto('https://site/basic')", ['https://site/basic/']).code).toBe("goto(appUrl(''))")
    expect(rel("goto('https://site/basic/')", ['https://site/basic']).code).toBe("goto(appUrl('/'))")
    expect(rel("goto('https://site/basic?x=1')").code).toBe("goto(appUrl('?x=1'))")
  })

  it('matches the host in any case, but the path exactly', () => {
    expect(rel("goto('https://SITE/basic/a')").code).toBe("goto(appUrl('/a'))")
    expect(rel("goto('https://site/Basic/a')").count).toBe(0)
  })

  it('never matches a longer host, another port, another scheme or a longer path', () => {
    for (const other of ['https://site.evil/basic/a', 'https://site:8443/basic/a', 'http://site/basic/a', 'https://site/basic-old/a', 'https://site/basicx']) {
      expect(rel(`goto('${other}')`).count, other).toBe(0)
    }
  })

  it('leaves every other site alone', () => {
    const src = "await page.goto('https://secure.login.gov/')"
    expect(rel(src)).toEqual({ code: src, count: 0 })
  })

  it('matches the variant and the run address, each giving the same path, the longer path winning', () => {
    const src = "goto('https://dev.site/basic/a'); goto('https://site/basic/a')"
    expect(rel(src, [VARIANT, 'https://dev.site/basic/']).code).toBe("goto(appUrl('/a')); goto(appUrl('/a'))")
    expect(rel("goto('https://site/pr-1/a')", ['https://site/', 'https://site/pr-1/']).code).toBe("goto(appUrl('/a'))")
  })

  it('does nothing without an address, or with one it cannot use', () => {
    const src = "goto('https://site/basic/a')"
    expect(rel(src, []).count).toBe(0)
    expect(rel(src, [undefined, '  ']).count).toBe(0)
    expect(rel(src, ['not an address']).count).toBe(0)
  })

  it("matches an address whose own query is ignored, keeping the page's query in the path", () => {
    expect(rel("goto('https://site/basic/a?tenant=1')", ['https://site/basic/?tenant=1']).code).toBe("goto(appUrl('/a?tenant=1'))")
  })
})

describe('which strings are read', () => {
  it('rewrites a string anywhere in code: assertions, variables, waits, arguments', () => {
    const src = [
      "const home = 'https://site/basic/home'",
      'await page.waitForURL("https://site/basic/done")',
      "await expect(link).toHaveAttribute('href', 'https://site/basic/help')",
    ].join('\n')
    expect(rel(src).code).toBe([
      "const home = appUrl('/home')",
      'await page.waitForURL(appUrl("/done"))',
      "await expect(link).toHaveAttribute('href', appUrl('/help'))",
    ].join('\n'))
  })

  it('rewrites a template string whose address ends before its first ${, keeping the rest', () => {
    expect(rel('goto(`https://site/basic/items/${id}?tab=${tab}`)').code).toBe('goto(appUrl(`/items/${id}?tab=${tab}`))')
    expect(rel('goto(`https://site/basic/`)').code).toBe('goto(appUrl(`/`))')
  })

  it('leaves a template string alone when the address runs straight into a ${', () => {
    expect(rel('goto(`https://site/basic${path}`)').count).toBe(0)
  })

  it('never touches a comment, an address in a regular expression there included', () => {
    const src = [
      '// opens https://site/basic/login',
      '/* https://site/basic/x */',
      '// await expect(page).toHaveURL(/https:\\/\\/site\\/basic\\/x/)',
    ].join('\n')
    expect(rel(src).count).toBe(0)
  })

  it('reads a string after a comment and a regular expression correctly', () => {
    const src = "const r = /a'b/ // it's\nawait page.goto('https://site/basic/a')"
    expect(rel(src).code).toBe("const r = /a'b/ // it's\nawait page.goto(appUrl('/a'))")
  })

  it('keeps an escape inside the path as written', () => {
    expect(rel("goto('https://site/basic/it\\'s')").code).toBe("goto(appUrl('/it\\'s'))")
  })
})

describe('the places a string is left alone', () => {
  it('an object key', () => {
    const src = "const pages = { 'https://site/basic/a': 1, \"https://site/basic/b\": 2 }"
    expect(rel(src).count).toBe(0)
  })

  it('an import path', () => {
    expect(rel("import x from 'https://site/basic/x.js'\nimport 'https://site/basic/y.js'").count).toBe(0)
    expect(rel("await import('https://site/basic/z.js')").count).toBe(0)
  })

  it('a tagged template', () => {
    expect(rel('const q = sql`https://site/basic/x`').count).toBe(0)
  })

  it('the title of a test, a group or a step', () => {
    const src = [
      "test('https://site/basic/login works', async () => {})",
      "test.describe('https://site/basic/ pages', () => {})",
      "await test.step('https://site/basic/a', async () => {})",
    ].join('\n')
    expect(rel(src).count).toBe(0)
  })

  it('a ternary value or a returned template is still rewritten', () => {
    expect(rel("const u = ok ? 'https://site/basic/a' : 'https://x/'").code).toBe("const u = ok ? appUrl('/a') : 'https://x/'")
    expect(rel('return `https://site/basic/${id}`').code).toBe('return appUrl(`/${id}`)')
  })

  it('code that runs in the page, which cannot reach appUrl, while the arguments handed to it are rewritten', () => {
    const src = [
      "await page.evaluate(() => fetch('https://site/basic/api/status'))",
      "await page.evaluate((u) => fetch(u), 'https://site/basic/api/status')",
      "await page.locator('form').evaluate((f) => { f.action = `https://site/basic/save` })",
      "await page.$eval('a', (a, base) => a.href.startsWith(base), 'https://site/basic/')",
      "await page.$$eval('a', (as) => as.filter(a => a.href === 'https://site/basic/x'))",
      "await page.waitForFunction(() => location.href === 'https://site/basic/done')",
      "await page.addInitScript(\"window.HOME = 'https://site/basic/'\")",
      "await this.page.evaluateHandle(() => new URL('https://site/basic/'))",
      "await rows.evaluateAll((rs) => rs.map(r => r.dataset.url === 'https://site/basic/r'))",
    ].join('\n')
    const out = rel(src).code.split('\n')
    expect(out[0]).toBe("await page.evaluate(() => fetch('https://site/basic/api/status'))")
    expect(out[1]).toBe("await page.evaluate((u) => fetch(u), appUrl('/api/status'))")
    expect(out[2]).toBe("await page.locator('form').evaluate((f) => { f.action = `https://site/basic/save` })")
    expect(out[3]).toBe("await page.$eval('a', (a, base) => a.href.startsWith(base), appUrl('/'))")
    expect(out.slice(4)).toEqual(src.split('\n').slice(4))
  })

  it('a whole test that hands the page a function by name, whose body runs in the page', () => {
    for (const handOver of ['page.evaluate(probe)', 'page.$eval(\'a\', check, 1)', 'page.waitForFunction(helpers.ready)', 'page.evaluate((window as any).probe)', 'page.addInitScript(makeScript())']) {
      const src = `const probe = () => fetch('https://site/basic/ping')\nawait page.goto('https://site/basic/')\nawait ${handOver}`
      expect(rel(src), handOver).toEqual({ code: src, count: 0 })
    }
  })

  it('still rewrites a test whose page code is all written in place', () => {
    const src = [
      "await page.goto('https://site/basic/')",
      "await page.evaluate(async () => { await fetch('https://site/basic/a') })",
      "await page.evaluate(function () { return 'https://site/basic/b' })",
      "await page.evaluate(x => x, 'https://site/basic/c')",
      "await page.evaluate(({ a }: { a: string }): Promise<number> => fetch(a).then(r => r.status), { a: 'https://site/basic/d' })",
      "await page.addInitScript({ content: \"window.HOME = 'https://site/basic/'\" })",
    ].join('\n')
    expect(rel(src).code.split('\n')).toEqual([
      "await page.goto(appUrl('/'))",
      "await page.evaluate(async () => { await fetch('https://site/basic/a') })",
      "await page.evaluate(function () { return 'https://site/basic/b' })",
      "await page.evaluate(x => x, appUrl('/c'))",
      "await page.evaluate(({ a }: { a: string }): Promise<number> => fetch(a).then(r => r.status), { a: appUrl('/d') })",
      "await page.addInitScript({ content: \"window.HOME = 'https://site/basic/'\" })",
    ])
  })

  it('a full address already inside appUrl is only trimmed to its path', () => {
    expect(rel("page.goto(appUrl('https://site/basic/login'))").code).toBe("page.goto(appUrl('/login'))")
  })
})

describe('a regular expression', () => {
  const url = (regex: string) => `await expect(page).toHaveURL(${regex})`
  const out = (regex: string, addresses?: string[]) => rel(url(regex), addresses).code

  it.each([
    ['a path and what may follow it', String.raw`/https:\/\/site\/basic\/search(\?|$)/`, String.raw`/\/search(\?|$)/`],
    ['anchored, with flags', String.raw`/^https:\/\/site\/basic\/search$/i`, String.raw`/^\/search$/i`],
    ['dots and slashes in a set', String.raw`/https:\/\/site\/basic[/?#]/`, '/[/?#]/'],
    ['the address and nothing else', String.raw`/https:\/\/site\/basic/`, '/(?:)/'],
    ['the address to the end', String.raw`/^https:\/\/site\/basic$/`, '/^$/'],
    ['a slash that may be there', String.raw`/https:\/\/site\/basic\/?$/`, String.raw`/\/?$/`],
    ['a group each of whose alternatives is a boundary', String.raw`/https:\/\/site\/basic(?:\/|\?|#|$)/`, String.raw`/(?:\/|\?|#|$)/`],
    ['a nested group', String.raw`/https:\/\/site\/basic(\/(a|b)|$)/`, String.raw`/(\/(a|b)|$)/`],
    ['an alternative in a group further on', String.raw`/https:\/\/site\/basic\/(a|b)/`, String.raw`/\/(a|b)/`],
    ['a group that may be left out, and then the end', String.raw`/https:\/\/site\/basic(\/x)?$/`, String.raw`/(\/x)?$/`],
    ['sets of one character', String.raw`/https:[/][/]site[/]basic[/]x/`, '/[/]x/'],
    ['a look-ahead further on', String.raw`/https:\/\/site\/basic\/(?!login)/`, String.raw`/\/(?!login)/`],
    ['a parameter', String.raw`/https:\/\/site\/basic\/search\?q=1/`, String.raw`/\/search\?q=1/`],
    ['the host in another case', String.raw`/https:\/\/SITE\/basic\/x/`, String.raw`/\/x/`],
  ])('keeps the rest exactly, under appUrl: %s', (_what, before, after) => {
    expect(out(before)).toBe(url(`appUrl(${after})`))
    // Saving it again changes nothing.
    expect(out(`appUrl(${after})`)).toBe(url(`appUrl(${after})`))
  })

  it.each([
    ['escaped dots', String.raw`/https:\/\/dev\.site\.example:8443\/x/`],
    ['dots a person wrote meaning dots', String.raw`/https:\/\/dev.site.example:8443\/x/`],
  ])('reads an address with %s', (_what, regex) => {
    expect(out(regex, ['https://dev.site.example:8443'])).toBe(url(String.raw`appUrl(/\/x/)`))
  })

  it('takes either address of the app, and the more specific of two', () => {
    expect(rel(url(String.raw`/https:\/\/dev\.site\/x/`), [VARIANT, 'https://dev.site']).code).toBe(url(String.raw`appUrl(/\/x/)`))
    expect(rel(url(String.raw`/https:\/\/site\/basic\/x/`), ['https://site', VARIANT]).code).toBe(url(String.raw`appUrl(/\/x/)`))
  })

  it.each([
    ['another page of the same host', String.raw`/https:\/\/site\/other\//`],
    ['a longer path', String.raw`/https:\/\/site\/basic-old/`],
    ['a longer host', String.raw`/https:\/\/site\.evil\/basic/`],
    ['another port', String.raw`/https:\/\/site:8443\/basic/`],
    ['another scheme', String.raw`/http:\/\/site\/basic/`],
    ['another site', String.raw`/https:\/\/login\.example\/basic/`],
    ['no scheme', String.raw`/site\/basic\/x/`],
    ['either scheme', String.raw`/https?:\/\/site\/basic\/x/`],
    ['an address further in', String.raw`/returnTo=https:\/\/site\/basic/`],
    ['any text before it', String.raw`/.*https:\/\/site\/basic\/x/`],
    ['an alternative that spans it all', String.raw`/https:\/\/site\/basic\/a|\/b/`],
    ['an alternative before it', String.raw`/\/b|https:\/\/site\/basic\/a/`],
    ['text that could go on with it', String.raw`/https:\/\/site\/basic\w*/`],
    ['a group that could go on with it', String.raw`/https:\/\/site\/basic(-old|\/x)/`],
    ['a group one alternative of which could', String.raw`/https:\/\/site\/basic(\/x|-old)/`],
    ['a set that could', String.raw`/https:\/\/site\/basic[/a-z]/`],
    ['a last letter that may not be there', String.raw`/https:\/\/site\/basic?\/x/`],
    ['a group that may be left out, and then text', String.raw`/https:\/\/site\/basic(\/x)?-old/`],
    ['a group one alternative of which is empty, and then text', String.raw`/https:\/\/site\/basic(\/x|)-old/`],
    ['a slash that may be left out, and then text', String.raw`/https:\/\/site\/basic\/?old/`],
    ['a look-ahead that could go on with it', String.raw`/https:\/\/site\/basic(?!-old)/`],
    ['the address in a group', String.raw`/(https:\/\/site\/basic)\/x/`],
  ])('is left as written: %s', (_what, regex) => {
    expect(rel(url(regex))).toEqual({ code: url(regex), count: 0 })
  })

  it('is read anywhere in the test, not only in a check on the address', () => {
    expect(rel(String.raw`await expect(link).toHaveAttribute('href', /^https:\/\/site\/basic\/help/)`).code)
      .toBe(String.raw`await expect(link).toHaveAttribute('href', appUrl(/^\/help/))`)
    expect(rel(String.raw`await page.waitForResponse(/https:\/\/site\/basic\/api\/x/)`).code).toBe(String.raw`await page.waitForResponse(appUrl(/\/api\/x/))`)
    expect(rel(String.raw`const SEARCH = /https:\/\/site\/basic\/search/`).code).toBe(String.raw`const SEARCH = appUrl(/\/search/)`)
  })

  it('is left in code that runs in the page, and a division is not one', () => {
    const inPage = String.raw`await page.evaluate(() => /https:\/\/site\/basic\/x/.test(location.href))`
    expect(rel(inPage).count).toBe(0)
    expect(rel("const a = total / count\nawait page.goto('https://site/basic/x') // b / c").code).toContain("appUrl('/x')")
  })

  it('already inside appUrl is only trimmed, however the call is spaced, and wrapped when it is another call', () => {
    const regex = String.raw`/^https:\/\/site\/basic\/x$/`
    expect(out(`appUrl(${regex})`)).toBe(url(String.raw`appUrl(/^\/x$/)`))
    expect(out(`appUrl( ${regex} )`)).toBe(url(String.raw`appUrl( /^\/x$/ )`))
    expect(out(`myappUrl(${regex})`)).toBe(url(String.raw`myappUrl(appUrl(/^\/x$/))`))
  })

  it('is taken out beside strings, each where it was', () => {
    const src = [
      "await page.goto('https://site/basic/search')",
      String.raw`await page.waitForURL(/https:\/\/site\/basic\/search\?/)`,
      "await expect(page).toHaveURL('https://site/basic/search?q=1')",
    ].join('\n')
    expect(rel(src)).toEqual({ count: 3, code: [
      "await page.goto(appUrl('/search'))",
      String.raw`await page.waitForURL(appUrl(/\/search\?/))`,
      "await expect(page).toHaveURL(appUrl('/search?q=1'))",
    ].join('\n') })
  })
})
