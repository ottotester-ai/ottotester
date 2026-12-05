/**
 * A Test Data value written as fixed text in a check on the page's address:
 * what the rewrite turns into a read, what it leaves, and what the one
 * detector behind the write check and the heal guard still finds. What the
 * rewritten scripts do in a browser is in `expectUrl.realRun.test.ts`.
 */
import { describe, expect, it } from 'vitest'
import { describeUrlValueHardcode, findUrlValueHardcodes, parameterizeUrlValues, type UrlValueField } from '../parameterizeUrlValues.js'
import { urlPartsOf } from '../urlChecks.js'

const KEYWORD: UrlValueField = { key: 'searchKeyword', value: 'laptops', source: 'fill' }
const EMPLOYEE: UrlValueField = { key: 'employeeId', value: '1042', source: 'fill' }

/** A test whose body, after its data read, is `body`. */
const spec = (body: string, before = "  await page.goto(appUrl('/start'))") => `import { test, expect } from '@playwright/test'
import { appUrl } from './app'
import { readData } from './shared-set'

test('a search', async ({ page }) => {
${before}
  const data = await readData('tc-1')
${body}
})
`
const rewrite = (body: string, fields: UrlValueField[] = [KEYWORD], before?: string) =>
  parameterizeUrlValues(spec(body, before), { fields, testCaseId: 'tc-1' })

/** The rewritten body, or undefined when the script is exactly as it was. */
const bodyOf = (body: string, fields?: UrlValueField[], before?: string): string | undefined => {
  const out = rewrite(body, fields, before)
  if (out.count === 0) {
    expect(out.code).toBe(spec(body, before))
    return undefined
  }
  // Nothing around the body moved.
  const [head, tail] = spec('%BODY%', before).split('%BODY%')
  expect(out.code.startsWith(head!) && out.code.endsWith(tail!)).toBe(true)
  return out.code.slice(head!.length, -tail!.length)
}

describe('a regex given to toHaveURL', () => {
  it.each([
    ['/\\/search\\?query=laptops/', '{ matches: /\\/search\\?/, params: { query: data.searchKeyword } }'],
    ['/\\/search\\?query=laptops\\b/', '{ matches: /\\/search\\?/, params: { query: data.searchKeyword } }'],
    ['/\\/search\\?query=laptops(&|$)/', '{ matches: /\\/search\\?/, params: { query: data.searchKeyword } }'],
    ['/\\/search\\?query=laptops(?:&|$)/', '{ matches: /\\/search\\?/, params: { query: data.searchKeyword } }'],
    ['/\\/search[?&]query=laptops/', '{ matches: /\\/search[?&]/, params: { query: data.searchKeyword } }'],
    ['/^https?:\\/\\/[^/]+\\/(search|find)\\?query=laptops/', '{ matches: /^https?:\\/\\/[^/]+\\/(search|find)\\?/, params: { query: data.searchKeyword } }'],
    ['/\\/search\\?tab=all&query=laptops/', "{ matches: /\\/search\\?/, params: { tab: 'all', query: data.searchKeyword } }"],
    ['/#\\/search\\?query=laptops/', '{ matches: /#\\/search\\?/, params: { query: data.searchKeyword } }'],
    ['/query=laptops/', '{ params: { query: data.searchKeyword } }'],
    ['/[?&]query=laptops/', '{ params: { query: data.searchKeyword } }'],
    ['/\\?query=laptops&sort-by=price/', "{ params: { query: data.searchKeyword, 'sort-by': 'price' } }"],
    ['/&query=laptops/', '{ params: { query: data.searchKeyword } }'],
  ])('%s', (regex, check) => {
    expect(bodyOf(`  await expect(page).toHaveURL(${regex})`)).toBe(`  await expectUrl(page, ${check})`)
  })

  it('reads the value decoded, whichever way it is encoded', () => {
    const lamp: UrlValueField = { key: 'searchKeyword', value: 'desk lamp' }
    for (const text of ['desk%20lamp', 'desk\\+lamp']) {
      expect(bodyOf(`  await expect(page).toHaveURL(/query=${text}/)`, [lamp])).toBe('  await expectUrl(page, { params: { query: data.searchKeyword } })')
    }
  })

  it('keeps its timeout, its semicolon and the page it is about', () => {
    expect(bodyOf('  await expect(popup).toHaveURL(/query=laptops/, { timeout: 2 * LIMIT }); // it is there'))
      .toBe('  await expectUrl(popup, { params: { query: data.searchKeyword } }, { timeout: 2 * LIMIT }); // it is there')
  })

  it.each([
    ['a value that is only part of the parameter', '/query=laptopsale/'],
    ['a part that stops inside the value', '/query=lap/'],
    ['no field with the value', '/\\/search\\?query=phones/'],
    ['the value in the path before the parameter', '/\\/laptops\\?query=phones/'],
    ['the value as a hash', '/\\/search#laptops/'],
    ['the value as a host', '/https:\\/\\/laptops\\//'],
    ['the value as a word in the path', '/\\/laptopsale\\?query=phones/'],
  ])('changes nothing: %s', (_, regex) => {
    expect(bodyOf(`  await expect(page).toHaveURL(${regex})`)).toBeUndefined()
  })
})

describe('what can not be said the same way is left, and named (criterion 9)', () => {
  it.each([
    ['anything between the page and the parameter', 'await expect(page).toHaveURL(/\\/search\\?.*query=laptops/)'],
    ['the end of the address', 'await expect(page).toHaveURL(/\\/search\\?query=laptops$/)'],
    ['another value the regex leaves open', 'await expect(page).toHaveURL(/\\/search\\?query=laptops&page=\\d+/)'],
    ['an alternative outside brackets', 'await expect(page).toHaveURL(/\\/find|\\/search\\?query=laptops/)'],
    ['letters of either case', 'await expect(page).toHaveURL(/\\/search\\?query=laptops/i)'],
    ['a name twice', 'await expect(page).toHaveURL(/\\?query=laptops&query=phones/)'],
    ['a hash after the parameter', 'await expect(page).toHaveURL(/\\?query=laptops#top/)'],
    ['a regex with the value as a path segment', 'await expect(page).toHaveURL(/\\/shop\\/laptops$/)'],
    ['a value in the path and another in a parameter', 'await expect(page).toHaveURL(/\\/shop\\/laptops\\?query=laptops/)'],
    ['a bare path', "await expect(page).toHaveURL('/search?query=laptops')"],
    ['a check with a message', "await expect(page, 'searched').toHaveURL(/query=laptops/)"],
    ['a soft check', 'await expect.soft(page).toHaveURL(/query=laptops/)'],
    ['a check that ignores case', 'await expect(page).toHaveURL(/query=laptops/, { ignoreCase: true })'],
    ['a check with another option beside its timeout', 'await expect(page).toHaveURL(/query=laptops/, { timeout: 9000, ignoreCase: true })'],
    ['options that cannot be read', 'await expect(page).toHaveURL(/query=laptops/, options)'],
    ['a check inside another call', 'await Promise.all([expect(page).toHaveURL(/query=laptops/), save.click()])'],
    ['a check with a fallback', 'await expect(page).toHaveURL(/query=laptops/)\n    .catch(() => undefined)'],
    ['a wait for the parameter alone', 'await page.waitForURL(/query=laptops/)'],
    ['a wait for a whole address', "await page.waitForURL(appUrl('/search?query=laptops'))"],
    ['a wait for a glob', "await page.waitForURL('**/search?query=laptops')"],
    ['an address put together', "await expect(page).toHaveURL(appUrl('/search') + '?query=laptops')"],
    ['a template', 'await expect(page).toHaveURL(`${base}/search?query=laptops`)'],
    ['a pattern built from text', "await expect(page).toHaveURL(new RegExp('/search\\\\?query=laptops'))"],
    ['a function', "await expect(page).toHaveURL(url => url.href.includes('query=laptops'))"],
    ['a comparison of page.url()', "expect(page.url()).toContain('query=laptops')"],
    ['a soft comparison of page.url()', "expect.soft(newPage.url()).toContain('query=laptops')"],
    ['a polled comparison of page.url()', "await expect.poll(() => page.url()).toContain('query=laptops')"],
    ['a comparison inside the subject', "expect(page.url().includes('query=laptops')).toBe(true)"],
    ['a whole address in the helper', "await expectUrl(page, { exactly: appUrl('/search?query=laptops') })"],
    ['a pattern in the helper', 'await expectUrl(page, { matches: /query=laptops/ })'],
    ['the query of an address with a route in its hash', "await expect(page).toHaveURL(appUrl('/?query=laptops#/search'))"],
    ['the parameters of a hash that is no route', "await expect(page).toHaveURL(appUrl('/search#results?query=laptops'))"],
    ['a name twice in an address', "await expect(page).toHaveURL(appUrl('/search?query=laptops&query=phones'))"],
    ['names an object would reorder', "await expect(page).toHaveURL(appUrl('/search?query=laptops&2=b'))"],
  ])('%s', (_, check) => {
    expect(bodyOf(`  ${check}`)).toBeUndefined()
    const hits = findUrlValueHardcodes(spec(`  ${check}`), [KEYWORD])
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every(h => h.keys[0] === 'searchKeyword')).toBe(true)
  })

  it('names the parameter and the form to use', () => {
    const [hit] = findUrlValueHardcodes(spec('  await expect(page).toHaveURL(/\\?.*query=laptops/)'), [KEYWORD])
    expect(describeUrlValueHardcode(hit!)).toBe(
      'checks the URL parameter "query" against the fixed value "laptops", which is data field "searchKeyword"; '
      + 'use expectUrl(page, { params: { query: data.searchKeyword } }), with the rest of the address beside it as matches (a part of it) or exactly (all of it)')
  })

  it('names a segment and both of its forms', () => {
    const [hit] = findUrlValueHardcodes(spec('  await expect(page).toHaveURL(/\\/employees\\/1042/)'), [EMPLOYEE])
    expect(describeUrlValueHardcode(hit!)).toBe(
      'checks the path of the URL against the fixed value "1042", which is data field "employeeId"; '
      + "use expectUrl(page, { exactly: appUrl(`/.../${encodeURIComponent(data.employeeId)}`) }) for the whole address, "
      + "or expectUrl(page, { matches: new RegExp('/.../' + encodeURIComponent(data.employeeId)) }) for a part of it")
  })

  it('leaves a value two fields have, and names both', () => {
    const fields = [KEYWORD, { key: 'category', value: 'laptops' }]
    expect(bodyOf('  await expect(page).toHaveURL(/\\/search\\?query=laptops/)', fields)).toBeUndefined()
    const [hit] = findUrlValueHardcodes(spec('  await expect(page).toHaveURL(/\\/search\\?query=laptops/)'), fields)
    expect(describeUrlValueHardcode(hit!)).toContain('which data fields "searchKeyword" and "category" both have')
  })

  it("never shows a value a prerequisite test made", () => {
    const [hit] = findUrlValueHardcodes(spec('  await expect(page).toHaveURL(/\\?id=E-77$/)'), [{ key: 'employeeId', value: 'E-77', from: { stateId: 'employee:active', key: 'id' } }])
    const line = describeUrlValueHardcode(hit!)
    expect(line).not.toContain('E-77')
    expect(line).toContain('data field "employeeId", provided by a prerequisite test')
  })
})

describe('a check whose text is kept in a name', () => {
  const named = (declared: string, check: string) => spec(`  ${declared}\n  ${check}`)
  const found = (code: string) => findUrlValueHardcodes(code, [KEYWORD]).map(h => h.param ?? 'path')

  it.each([
    ['a pattern', 'const expected = /\\/search\\?query=laptops/', 'await expect(page).toHaveURL(expected)'],
    ['a pattern with a type, and a comment after it', 'const expected: RegExp = /query=laptops/ // the results', 'await expect(page).toHaveURL(expected)'],
    ['a path', "const results = '/search?query=laptops'", 'await expect(page).toHaveURL(appUrl(results))'],
    ['a path in a template', "const results = '/search?query=laptops'", 'await expect(page).toHaveURL(`${base}${results}`)'],
    ['a whole address', "const url = appUrl('/search?query=laptops')", 'await page.waitForURL(url)'],
    ['an address on lines of its own', "const url =\n    appUrl(\n      '/search?query=laptops',\n    )", 'await expect(page).toHaveURL(url)'],
    ['an address put together', "const url = base" + String.fromCharCode(10) + "    + '?query=laptops'", 'await expect(page).toHaveURL(url)'],
    ['text for a pattern', "let text = '/search\\\\?query=laptops'", 'await expect(page).toHaveURL(new RegExp(text))'],
    ['one property', "const URLS = { home: '/', results: /query=laptops/ }", 'await expect(page).toHaveURL(URLS.results)'],
    ['a name for a name', 'const a = /query=laptops/\n  const b = a', 'await expect(page).toHaveURL(b)'],
    ['a pattern for the helper', 'const part = /query=laptops/', 'await expectUrl(page, { matches: part })'],
    ['the whole check for the helper', 'const check = { matches: /query=laptops/ }', 'await expectUrl(page, check)'],
    ['a function', 'const results = () => /query=laptops/', 'await expect(page).toHaveURL(results())'],
    ['the address of the page', 'const now = page.url()', "expect(now).toContain('query=laptops')"],
    ['a part of the address of the page', 'const now = new URL(page.url())', "expect(now.search).toBe('?query=laptops')"],
  ])('%s is named, and left as it is', (_, declared, check) => {
    const code = named(declared, check)
    expect(found(code)).toEqual(['query'])
    expect(parameterizeUrlValues(code, { fields: [KEYWORD], testCaseId: 'tc-1' })).toEqual({ code, count: 0 })
  })

  it('a value for a parameter of the helper is named as quoted', () => {
    expect(findUrlValueHardcodes(named("const words = 'laptops'", 'await expectUrl(page, { params: { query: words } })'), [KEYWORD]))
      .toMatchObject([{ param: 'query', quoted: true }])
    expect(found(named('const words = data.searchKeyword', 'await expectUrl(page, { params: { query: words } })'))).toEqual([])
  })

  it('a name at the top of the file counts wherever it is, and a name of another test does not', () => {
    const check = '  await expect(page).toHaveURL(RESULTS)'
    expect(found(`${spec(check)}const RESULTS = /query=laptops/\n`)).toEqual(['query'])
    expect(found(`test('other', async () => {\n  const RESULTS = /query=laptops/\n})\n${spec(check)}`)).toEqual([])
  })

  it('the nearest declaration is the one that counts', () => {
    const inner = spec("  const url = /query=laptops/\n  await test.step('look', async () => {\n    const url = /tab=all/\n    await expect(page).toHaveURL(url)\n  })")
    expect(found(inner)).toEqual([])
  })

  it.each([
    ['another property', "const URLS = { home: /tab=all/, results: /query=laptops/ }", 'await expect(page).toHaveURL(URLS.home)'],
    ['the statement after it', 'const url = /tab=all/\n  const link = /query=laptops/', 'await expect(page).toHaveURL(url)'],
    ['a property of the same name', 'const results = /query=laptops/', 'await expect(page).toHaveURL(app.results)'],
    ['a property of a property', 'const results = /query=laptops/', 'await expect(page).toHaveURL(app.urls.results)'],
    ['the statement after it on its line', 'const url = /tab=all/; const link = /query=laptops/', 'await expect(page).toHaveURL(url)'],
    ['the name declared with it', 'const url = /tab=all/, link = /query=laptops/', 'await expect(page).toHaveURL(url)'],
    ['a key of the same name', 'const matches = /query=laptops/', 'await expectUrl(page, { matches: /tab=all/ })'],
    ['the address of a request', 'const now = request.url()', "expect(now).toContain('query=laptops')"],
    ['a name it does not use', 'const other = /query=laptops/', 'await expect(page).toHaveURL(/tab=all/)'],
  ])('%s is not', (_, declared, check) => {
    expect(found(named(declared, check))).toEqual([])
  })

  it('two names for each other end', () => {
    expect(found(named('const a = b\n  const b = a', 'await expect(page).toHaveURL(a)'))).toEqual([])
  })

  it('a page the test opens by name is part of the app too', () => {
    const search: UrlValueField = { key: 'searchKeyword', value: 'search' }
    const before = "  const START = '/search'\n  await page.goto(appUrl(START))"
    expect(findUrlValueHardcodes(spec('  await expect(page).toHaveURL(/\\/search$/)', before), [search])).toEqual([])
    expect(bodyOf("  await expect(page).toHaveURL(appUrl('/search?query=search'))", [search], before))
      .toBe("  await expectUrl(page, { exactly: appUrl('/search'), params: { query: data.searchKeyword } })")
  })
})

describe('a whole address given to toHaveURL', () => {
  it.each([
    ["appUrl('/search?query=laptops')", "{ exactly: appUrl('/search'), params: { query: data.searchKeyword } }"],
    ["appUrl('?query=laptops')", "{ exactly: appUrl(''), params: { query: data.searchKeyword } }"],
    ["'https://shop.example/search?query=laptops'", "{ exactly: 'https://shop.example/search', params: { query: data.searchKeyword } }"],
    ['"https://shop.example/search?tab=it\'s&query=laptops#top"', "{ exactly: 'https://shop.example/search#top', params: { tab: 'it\\'s', query: data.searchKeyword } }"],
    ["appUrl('/#/search?query=laptops')", "{ exactly: appUrl('/#/search'), params: { query: data.searchKeyword } }"],
    ["appUrl('/?lang=en#!/search?query=laptops')", "{ exactly: appUrl('/?lang=en#!/search'), params: { query: data.searchKeyword } }"],
  ])('%s', (address, check) => {
    expect(bodyOf(`  await expect(page).toHaveURL(${address})`)).toBe(`  await expectUrl(page, ${check})`)
  })

  it('reads a whole path segment from its field (criterion 7)', () => {
    expect(bodyOf("  await expect(page).toHaveURL(appUrl('/employees/1042?tab=pay#notes'))", [EMPLOYEE]))
      .toBe('  await expectUrl(page, { exactly: appUrl(`/employees/${encodeURIComponent(data.employeeId)}?tab=pay#notes`) })')
    expect(bodyOf("  await expect(page).toHaveURL('https://hr.example/people/1042')", [EMPLOYEE]))
      .toBe('  await expectUrl(page, { exactly: `https://hr.example/people/${encodeURIComponent(data.employeeId)}` })')
  })

  it('keeps what a template would read as code', () => {
    expect(bodyOf("  await expect(page).toHaveURL(appUrl('/a`b/${c}/1042'))", [EMPLOYEE]))
      .toBe('  await expectUrl(page, { exactly: appUrl(`/a\\`b/\\${c}/${encodeURIComponent(data.employeeId)}`) })')
  })

  it('changes only the parameter when the test opens the segment (criterion 8)', () => {
    const search: UrlValueField = { key: 'searchKeyword', value: 'search' }
    const before = "  await page.goto(appUrl('/search'))"
    expect(bodyOf("  await expect(page).toHaveURL(appUrl('/search?query=search'))", [search], before))
      .toBe("  await expectUrl(page, { exactly: appUrl('/search'), params: { query: data.searchKeyword } })")
    expect(findUrlValueHardcodes(spec("  await expect(page).toHaveURL(/\\/search$/)", before), [search])).toEqual([])
  })

  it('leaves an address whose segment or parameter two fields have', () => {
    const fields = [KEYWORD, { key: 'category', value: 'laptops' }, EMPLOYEE]
    expect(bodyOf("  await expect(page).toHaveURL(appUrl('/laptops/1042'))", fields)).toBeUndefined()
    expect(bodyOf("  await expect(page).toHaveURL(appUrl('/people/1042?query=laptops'))", fields)).toBeUndefined()
  })
})

describe('a regex given to waitForURL', () => {
  it('keeps waiting for the page, then checks the page and the parameter on one address', () => {
    expect(bodyOf('  await page.waitForURL(/\\/search\\?query=laptops/)\n  await save.click()')).toBe(
      '  await page.waitForURL(/\\/search\\?/)\n'
      + '  await expectUrl(page, { matches: /\\/search\\?/, params: { query: data.searchKeyword } })\n'
      + '  await save.click()')
  })

  it('keeps its options, its semicolon and the comment beside it', () => {
    expect(bodyOf("    await page.waitForURL(/\\/search\\?query=laptops/, { waitUntil: 'commit', timeout: 9000 }); // slow")).toBe(
      "    await page.waitForURL(/\\/search\\?/, { waitUntil: 'commit', timeout: 9000 }); // slow\n"
      + '    await expectUrl(page, { matches: /\\/search\\?/, params: { query: data.searchKeyword } }, { timeout: 9000 });')
  })
})

describe('a value quoted in the helper call', () => {
  it('reads its field, which no planned field gives it (criterion 18)', () => {
    expect(bodyOf("  await expectUrl(page, { matches: /\\/search/, params: { query: 'laptops', 'sort': \"price\" } })"))
      .toBe("  await expectUrl(page, { matches: /\\/search/, params: { query: data.searchKeyword, 'sort': \"price\" } })")
  })

  it('is named when it can not be read, and is marked as quoted', () => {
    const fields = [KEYWORD, { key: 'category', value: 'laptops' }]
    expect(bodyOf("  await expectUrl(page, { params: { query: 'laptops' } })", fields)).toBeUndefined()
    expect(findUrlValueHardcodes(spec("  await expectUrl(page, { params: { query: 'laptops' } })"), fields))
      .toEqual([{ param: 'query', value: 'laptops', keys: ['searchKeyword', 'category'], fromPrerequisite: false, quoted: true }])
  })
})

describe('what is never changed nor named (criterion 10)', () => {
  it.each([
    ['a part of a word', 'await expect(page).toHaveURL(/\\/laptopsale\\?query=laptopsale/)'],
    ['a host', "await expect(page).toHaveURL('https://laptops.example/laptopsale')"],
    ['a host that is the whole value', "await expect(page).toHaveURL('https://laptops/')"],
    ['a hash', "await expect(page).toHaveURL(appUrl('/search#laptops'))"],
    ['a hash that looks like a parameter', "await expect(page).toHaveURL(appUrl('/search#query=laptops'))"],
    ['a hash with more than one part', "await expect(page).toHaveURL(appUrl('/search#tab&query=laptops'))"],
    ['a segment with an equals sign in it', "await expect(page).toHaveURL(appUrl('/search/query=laptops'))"],
    ['a segment of a hash route', "await expect(page).toHaveURL(appUrl('/#/shop/laptops'))"],
    ['a goto', "await page.goto(appUrl('/search?query=laptops'))"],
    ['a title', 'await expect(page).toHaveTitle(/query=laptops/)'],
    ['a request address', "await page.waitForRequest(/query=laptops/)\n  expect(request.url()).toContain('query=laptops')"],
    ['a check that it is not there', 'await expect(page).not.toHaveURL(/query=laptops/)'],
    ['another check that it is not there', "expect(page.url()).not.toContain('query=laptops')"],
    ['a third check that it is not there', "expect(page.url().includes('query=laptops')).toBe(false)"],
    ['a parameter whose value only looks like another', "await expectUrl(page, { params: { filter: 'query=laptops' } })"],
    ['a comment', '// await expect(page).toHaveURL(/query=laptops/)'],
    ['any other text', "await expect(page.getByText('query=laptops')).toBeVisible()"],
  ])('%s', (_, code) => {
    expect(bodyOf(`  ${code}`)).toBeUndefined()
    expect(findUrlValueHardcodes(spec(`  ${code}`), [KEYWORD])).toEqual([])
  })

  it('a value under 2 characters, a file, a value the test hands on, or a key no script can read', () => {
    for (const field of [
      { key: 'page', value: '2' },
      { key: 'upload', value: 'laptops', kind: 'file' },
      { key: 'caseNumber', value: 'laptops', source: 'handOn' },
      { key: 'not a key', value: 'laptops' },
      { key: 'empty', value: '' },
      { key: 'none' },
    ]) {
      const code = '  await expect(page).toHaveURL(/\\/search\\?query=laptops&page=2/)'
      expect(bodyOf(code, [field])).toBeUndefined()
      expect(findUrlValueHardcodes(spec(code), [field])).toEqual([])
    }
  })

  it('a hook, which has no data of its own', () => {
    const code = `${spec('  await save.click()')}test.afterEach(async ({ page }) => {\n  await expect(page).toHaveURL(/query=laptops/)\n})\n`
    expect(parameterizeUrlValues(code, { fields: [KEYWORD], testCaseId: 'tc-1' })).toEqual({ code, count: 0 })
    expect(findUrlValueHardcodes(code, [KEYWORD])).toEqual([])
  })
})

describe('where data can be read', () => {
  const check = '  await expect(page).toHaveURL(/query=laptops/)'
  const read = (code: string, testCaseId?: string) => parameterizeUrlValues(code, { fields: [KEYWORD], testCaseId })

  it('not before the read, which the writer is told', () => {
    const code = spec('  await save.click()', check)
    expect(read(code, 'tc-1').count).toBe(0)
    expect(findUrlValueHardcodes(code, [KEYWORD])).toHaveLength(1)
  })

  it('not outside the block the read is in', () => {
    const code = `test('a', async ({ page }) => {
  await test.step('one', async () => {
    const data = await readData('tc-1')
    await expect(page).toHaveURL(/query=laptops/)
  })
  await test.step('two', async () => {
    await expect(page).toHaveURL(/query=laptops/)
  })
})
`
    const out = read(code, 'tc-1')
    expect(out.count).toBe(1)
    expect(out.code).toContain('    await expectUrl(page, { params: { query: data.searchKeyword } })\n  })\n  await test.step(\'two\'')
    expect(out.code).toContain("toHaveURL(/query=laptops/)")
  })

  it('in a step after the read', () => {
    const out = read(spec(`  await test.step('look', async () => {\n  ${check}\n  })`), 'tc-1')
    expect(out.code).toContain('    await expectUrl(page, { params: { query: data.searchKeyword } })\n  })')
  })

  it("in the test whose data it is, never in another test of the file", () => {
    const other = spec(check).split('\n').slice(4).join('\n').replace('tc-1', 'tc-2')
    const out = read(spec(check) + other, 'tc-1')
    expect(out.count).toBe(1)
    expect(out.code.endsWith(other)).toBe(true)
    // Without the test's id, two reads can't be told apart.
    expect(read(spec(check) + other).count).toBe(0)
    expect(read(spec(check)).count).toBe(1)
    expect(read(spec(check), 'tc-9').count).toBe(0)
  })

  it('not in a script with a helper of its own by that name', () => {
    const code = `${spec(check)}async function expectUrl(page: Page) {}\n`
    expect(read(code, 'tc-1')).toEqual({ code, count: 0 })
  })
})

describe('run twice', () => {
  it('changes nothing the second time, and leaves nothing to name', () => {
    const body = [
      '  await expect(page).toHaveURL(/\\/search\\?query=laptops/)',
      "  await expect(page).toHaveURL(appUrl('/search?query=laptops'))",
      "  await expect(page).toHaveURL(appUrl('/employees/1042'))",
      '  await page.waitForURL(/\\/search\\?query=laptops/)',
      "  await expectUrl(page, { params: { query: 'laptops' } })",
    ].join('\n')
    const once = rewrite(body, [KEYWORD, EMPLOYEE])
    expect(once.count).toBe(5)
    expect(parameterizeUrlValues(once.code, { fields: [KEYWORD, EMPLOYEE], testCaseId: 'tc-1' })).toEqual({ code: once.code, count: 0 })
    expect(findUrlValueHardcodes(once.code, [KEYWORD, EMPLOYEE])).toEqual([])
  })
})

describe('the parts of a check in a plan', () => {
  it('reads a pattern written as plain text and as a regex alike', () => {
    for (const pattern of ['/search?query=desk+lamp', '/search\\?query=desk%20lamp', 'query=desk+lamp(&|$)', '/search?tab=x&query=desk\\+lamp']) {
      expect(urlPartsOf(pattern, 'pattern')).toContainEqual({ param: 'query', value: 'desk lamp' })
    }
  })

  it('reads an address, its path and its parameters apart', () => {
    expect(urlPartsOf('https://shop.example/a/b%20c?x=1&y=two+words#/r?z=3', 'address')).toEqual([
      { value: 'a' }, { value: 'b c' }, { param: 'x', value: '1' }, { param: 'y', value: 'two words' }, { param: 'z', value: '3' },
    ])
  })
})

describe('a regular expression under appUrl', () => {
  const out = (check: string) => rewrite(`  ${check}`).code

  it.each([
    ['a part and a parameter', String.raw`await expect(page).toHaveURL(appUrl(/\/search\?query=laptops/))`, String.raw`await expectUrl(page, { matches: appUrl(/\/search\?/), params: { query: data.searchKeyword } })`],
    ['anchored', String.raw`await expect(page).toHaveURL(appUrl(/^\/search\?query=laptops/))`, String.raw`await expectUrl(page, { matches: appUrl(/^\/search\?/), params: { query: data.searchKeyword } })`],
    ['nothing but a parameter, still under the address', String.raw`await expect(page).toHaveURL(appUrl(/\?query=laptops/))`, 'await expectUrl(page, { matches: appUrl(/^/), params: { query: data.searchKeyword } })'],
  ])('reads the field: %s', (_what, before, after) => {
    expect(out(before)).toContain(after)
  })

  it('reads the field in a wait too', () => {
    expect(out(String.raw`await page.waitForURL(appUrl(/\/search\?query=laptops/))`)).toContain(
      'await page.waitForURL(appUrl(/\\/search\\?/))\n  await expectUrl(page, { matches: appUrl(/\\/search\\?/), params: { query: data.searchKeyword } })')
  })

  it('is left, and named, when it cannot be said the same way', () => {
    const check = String.raw`await expect(page).toHaveURL(appUrl(/\/search\?query=laptops$/i))`
    expect(out(check)).toContain(check)
    expect(findUrlValueHardcodes(spec(`  ${check}`), [KEYWORD])).toMatchObject([{ param: 'query', value: 'laptops' }])
  })
})

describe('a check of what the address is NOT', () => {
  it.each([
    String.raw`await expect(page).not.toHaveURL(/\/search\?query=laptops/)`,
    "expect(page.url()).not.toContain('query=laptops')",
    "expect(page.url().includes('query=laptops')).toBe(false)",
    "expect(page.url().includes('query=laptops')).toBeFalsy()",
  ])('is neither changed nor named: %s', (check) => {
    expect(rewrite(`  ${check}`).count).toBe(0)
    expect(findUrlValueHardcodes(spec(`  ${check}`), [KEYWORD])).toEqual([])
  })
})
