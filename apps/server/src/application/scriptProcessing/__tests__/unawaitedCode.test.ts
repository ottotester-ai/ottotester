/**
 * Code in a script that nothing waits for (`unawaitedCode.ts`): what is told,
 * what is right, and the `await` a kept check is shown with.
 */
import { describe, expect, it } from 'vitest'
import * as helpers from '@server/application/fixtures/runtime.js'
import { ASYNC_HELPERS, ensureHelperImports } from '../ensureHelperImports.js'
import { describeUnawaitedCode, findUnawaitedCode, withAwait } from '../unawaitedCode.js'

const inTest = (body: string, above = '') => `import { test, expect, type Page, type Locator } from '@playwright/test'\n${above}\ntest('T', async ({ page, context, request }) => {\n  ${body}\n})\n`
const found = (body: string, above?: string) => findUnawaitedCode(inTest(body, above))
const CHECK = "expect(page.getByRole('list')).toBeVisible()"

describe('what is only started', () => {
  it.each([
    ['a check on an element', CHECK],
    ['a check that is not', "expect(page.getByRole('list')).not.toBeVisible()"],
    ['a soft check', "expect.soft(page.getByRole('list')).toBeVisible()"],
    ['a check on the address', "expect(page).toHaveURL('/a')"],
    ['a check on a picture', 'expect(page).toHaveScreenshot()'],
    ['a check on what the page says it is', "expect(page.locator('main')).toMatchAriaSnapshot('- list')"],
    ['a check on an answer', 'expect(answer).toBeOK()'],
    ['one that is polled', 'expect.poll(async () => n).toBe(1)'],
    ['one that is tried again', 'expect(async () => { await x.click() }).toPass()'],
    ['one that tries a function of the script again', 'expect(() => go()).toPass()'],
    ['one of what a name becomes', 'expect(later).resolves.toBe(1)'],
    ['one that a name fails', 'expect(later).rejects.toThrow()'],
    ['one of what a promise becomes', 'expect(page.title()).resolves.toBe(1)'],
    ['one that a promise fails', 'expect(x.click()).rejects.toThrow()'],
    ['a wait', "page.getByText('a').waitFor()"],
    ['a wait for the address', "page.waitForURL('/a')"],
    ['a pause', 'page.waitForTimeout(100)'],
    ['a click', "page.getByRole('button').click()"],
    ['a fill', "page.getByLabel('a').fill('b')"],
    ['a key', "page.keyboard.press('Enter')"],
    ['a move of the mouse', 'page.mouse.move(1, 2)'],
    ['an address opened', "page.goto('/a')"],
    ['a page closed', 'page.close()'],
    ['a page of the context closed', 'const other = await context.newPage()\n  other.close()'],
    ['a page another opens closed', "const popup = await page.waitForEvent('popup')\n  popup.close()"],
    ['the first of some filled', "page.locator('a').first().fill('b')"],
    ['the context closed', 'page.context().close()'],
    ['a call to the app', "request.post('/a')"],
    ['a call to the app from the page', "page.request.get('/a')"],
    ['the saved sign-in', "page.context().storageState({ path: 'a' })"],
    ['a step', "test.step('a', async () => {})"],
    ['a helper', "readData('tc')"],
    ['an address check', "expectUrl(page, { exactly: appUrl('/a') })"],
    ['a Promise.all', `Promise.all([${CHECK}])`],
    ['a chain from nothing', `Promise.resolve().then(async () => { await ${CHECK} })`],
  ])('%s', (_, code) => {
    expect(found(code)).toEqual([code.split('\n').at(-1)!.trim().replace(/\s+/g, ' ')])
    expect(found(code.replace(/([^\n]*)$/, line => `await ${line.trim()}`))).toEqual([])
  })

  it.each([
    ['an async function', 'const go = async () => {}'],
    ['a function that says it returns a promise', 'function go(): Promise<void> { return later }'],
    ['a function that returns one', `const go = (page: Page) => ${CHECK}`],
    ['a function that returns one on one path', `function go(page: Page) { if (a) return 1\n return page.goto('/a') }`],
    ['a function that returns what another does', `const look = async () => {}\nconst go = () => look()`],
    ['a function that chooses between two', `const go = (page: Page) => (a ? 1 : ${CHECK})`],
  ])('%s of the script', (_, above) => {
    expect(found('go(page)', above)).toEqual(['go(page)'])
    expect(found('await go(page)', above)).toEqual([])
  })

  it('no function of the script that returns none', () => {
    expect(found('go()', 'const go = () => go()')).toEqual([])
    expect(found('go()', "function go() { const inner = () => { return later.goto('/a') }\n return 1 }")).toEqual([])
    expect(found('go()', 'class Box { go() {} }')).toEqual([])
  })

  it('a method of a class of the script, or of an object', () => {
    expect(found('box.open()', 'class Box { async open() {} }')).toEqual(['box.open()'])
    expect(found('box.shut()', 'class Box { async open() {} shut() {} }')).toEqual([])
    expect(found('box.open()', 'class Box { open = async () => {} }')).toEqual(['box.open()'])
    expect(found('box.open()', 'const box = { open: async () => {}, shut: () => {} }')).toEqual(['box.open()'])
    expect(found('box.shut()', 'const box = { open: async () => {}, shut: () => {} }')).toEqual([])
  })

  it('nothing of an imported helper, by a name others have', () => {
    expect(found("helper.fill('a')", "import { helper } from './helper'")).toEqual([])
    // A name only Playwright has is told on what the file doesn't show.
    expect(found('helper.click()', "import { helper } from './helper'")).toEqual(['helper.click()'])
  })

  it('no method the script itself gives a name of Playwright\'s, whatever it is called on', () => {
    expect(found('make().click()', 'class Box { click() {} }')).toEqual([])
    expect(found('make().click()', 'class Box { click = () => {} }')).toEqual([])
    expect(found('make().click()')).toEqual(['make().click()'])
    expect(found("page.locator('a').click()", 'class Box { click() {} }')).toEqual(["page.locator('a').click()"])
  })

  it('an element by any name it has', () => {
    for (const name of ["const box = page.locator('a')", "let box = page.locator('a')", "const all = page.locator('a')\n  const box = all.first()", "const [box] = await page.locator('a').all()"]) expect(found(`${name}\n  box.click()`)).toEqual(['box.click()'])
    expect(found("let box = page.locator('a')\n  box.fill('b')")).toEqual(["box.fill('b')"])
    expect(found('look(box)', 'const look = (box: Locator) => { box.fill("a") }')).toEqual(['box.fill("a")'])
    expect(found('', "class Search {\n  box = this.page.locator('a')\n  constructor(readonly page: Page) {}\n  type() { this.box.fill('a') }\n}")).toEqual(["this.box.fill('a')"])
  })

  it('nothing of what can be run or not as it stands', () => {
    for (const code of [
      'const seen = new Map()\n  seen.clear()', 'const all = new Array(3)\n  all.fill(0)', '[1].fill(2)', 'let seen = new Set()\n  seen.delete(1)', 'const names = [1]\n  names.filter(Boolean).fill(0)',
      'expect(await page.title()).toBe(1)', "expect(page.url()).toMatch(/a/)", "page.on('dialog', d => d.accept())", 'expect(() => go()).toThrow()', 'const box = { click: () => {} }\n  box.click()', "app.request.get('/a')", 'const nav = new Nav()\n  nav.goto(1)', 'page.setDefaultTimeout(1)', 'saved.save("a", 1)', 'test.setTimeout(1)', 'console.log(1)',
      'const rows = [1]\n  rows.forEach(r => { seen.add(r) })', 'const n = [1].map(r => r + 1)', "const row = page.getByRole('row')", 'expect(1).toBe(1)', 'go()', "noteCreateAttempt('a')", 'handle.click.name', 'file.close()',
      'page.locator("a")', 'function go() { return 1 }\n  go()', 'expect(x)',
    ]) expect(found(code)).toEqual([])
  })

  it('nothing of what runs in the page', () => {
    expect(found("await page.evaluate(() => { document.querySelector('a').click() })")).toEqual([])
    expect(found("await page.locator('a').evaluate(el => { el.click() })")).toEqual([])
    expect(found("await page.$eval('a', el => { el.click() })")).toEqual([])
    expect(found("page.evaluate(() => { el.click() })")).toEqual(['page.evaluate(() => { el.click() })'])
    expect(found('await page.evaluate(() => 1, page.title())')).toEqual(['page.title()'])
  })
})

describe('what is waited for', () => {
  it.each([
    ['awaited', `await ${CHECK}`],
    ['awaited in brackets', `await (${CHECK} as Promise<void>)`],
    ['awaited for its value', "const n = await page.locator('a').count()"],
    ['awaited on one path of two', `await (a ? ${CHECK} : undefined)`],
    ['awaited when something is so', `await (a && ${CHECK})`],
    ['awaited when nothing else is', `await (a ?? ${CHECK})`],
    ['awaited, whatever is there if it is not', `await (${CHECK} || 1)`],
    ['awaited after something else', `await (go(), ${CHECK})`],
    ['awaited with what follows it', `await ${CHECK}.then(() => 1)`],
    ['awaited with what its failure does', `await ${CHECK}.catch(() => {})`],
    ['returned by a step', `await test.step('a', () => ${CHECK})`],
    ['returned by a function', `const look = () => { return ${CHECK} }\n  await look()`],
    ['in a Promise.all', `await Promise.all([${CHECK}, page.goto('/a')])`],
    ['in the list a Promise.all is given', `const all = [${CHECK}]\n  await Promise.all(all)`],
    ['in lists of what each gives', "await Promise.all(['a'].flatMap(a => [page.goto(a), page.close()]))"],
    ['in a Promise.all in a Promise.all', `await Promise.all([Promise.all([${CHECK}])])`],
    ['kept, asked about and awaited', `const shown = ${CHECK}\n  const a = shown === b\n  await shown`],
    ['kept by two names and awaited', `let other\n  const shown = ${CHECK}\n  other = shown\n  await shown`],
    ['returned by a function called where it is written', `await (() => ${CHECK})()`],
    ['kept in place of one that is done, and awaited', `let shown = Promise.resolve()\n  shown = ${CHECK}\n  await shown`],
    ['kept again and awaited', `let shown = Promise.resolve()\n  await shown\n  shown = ${CHECK}\n  await shown`],
    ['in a list in a list', `const all = [${CHECK}]\n  await Promise.all([...all, page.goto('/a')])`],
    ['for each of a list', "await Promise.all(['a'].map(async a => { await page.goto(a) }))"],
    ['for each of a list, in short', "await Promise.all(['a'].map(a => page.goto(a)))"],
    ['for each of a list, by name', "const go = async (a: string) => { await page.goto(a) }\n  await Promise.all(['a'].map(go))"],
    ['kept and awaited later', `const shown = ${CHECK}\n  await page.goto('/a')\n  await shown`],
    ['kept in what is made before it', `let shown: Promise<void>\n  shown = ${CHECK}\n  await shown`],
    ['kept and awaited with others', `const shown = ${CHECK}\n  await Promise.all([shown, page.goto('/a')])`],
    ['kept in a step and awaited in another', `let shown: Promise<void>\n  await test.step('a', async () => { shown = ${CHECK} })\n  await test.step('b', async () => { await shown })`],
    ['kept under the same condition', `if (a) {\n    const shown = ${CHECK}\n    await shown\n  }`],
    ['kept after a way out', `if (a) return\n  const shown = ${CHECK}\n  await shown`],
    ['kept, for what the page opens', "const popup = page.waitForEvent('popup')\n  await page.locator('a').click()\n  const other = await popup\n  await other.close()"],
    ['a wait kept, its failure caught where it is awaited', "const later = page.waitForEvent('popup')\n  try { await later } catch {}"],
    ['pushed to a list that is awaited', `const all: Promise<void>[] = []\n  for (const a of b) all.push(${CHECK})\n  await Promise.all(all)`],
    ['in a list whose each is awaited', `const all = [${CHECK}]\n  for (const a of all) await a`],
    ['in a list awaited as it comes', `const all = [${CHECK}]\n  for await (const a of all) {}`],
    ['handed to a function that awaits it', `await settle(${CHECK})`, 'const settle = async (what: Promise<void>) => { await what }'],
    ['handed to a function that returns it', `await settle(1, ${CHECK})`, 'function settle(n: number, what: Promise<void>) { return Promise.all([what, timer(n)]) }'],
    ['handed to a function, and returned', `await settle(${CHECK})`, 'const settle = (what: Promise<void>) => { return what }'],
    ['a page event that does something', "page.on('download', d => d.saveAs('a'))"],
    ['polled', 'await expect.poll(() => page.locator("a").count()).toBe(1)'],
    ['what a promise becomes', 'await expect(page.title()).resolves.toBe(1)'],
  ])('%s', (_, code, above?: string) => {
    expect(found(code, above)).toEqual([])
  })

  it.each([
    ['put after void', `void ${CHECK}`],
    ['kept and never awaited', `const shown = ${CHECK}`],
    ['kept and awaited on a condition', `const shown = ${CHECK}\n  if (a) await shown`],
    ['kept and awaited in one half of a choice', `const shown = ${CHECK}\n  a ? await shown : null`],
    ['kept and awaited in a loop', `const shown = ${CHECK}\n  for (const a of b) await shown`],
    ['kept and awaited after a way out', `const shown = ${CHECK}\n  if (a) return\n  await shown`],
    ['kept and awaited after a way out of a step', `await test.step('a', async () => {\n    const shown = ${CHECK}\n    if (a) return\n    await shown\n  })`],
    ['kept and awaited in a function nothing calls', `const shown = ${CHECK}\n  const later = async () => { await shown }`],
    ['kept and awaited by a timer', `const shown = ${CHECK}\n  setTimeout(async () => { await shown }, 1)`],
    ['kept, its failure caught where it is awaited', `const shown = ${CHECK}\n  try { await shown } catch {}`],
    ['kept in place of another', `let shown = ${CHECK}\n  shown = undefined`],
    ['kept, and another of its name awaited', `{ const shown = ${CHECK} }\n  const shown = 1\n  await shown`],
    ['kept in a property', `box.shown = ${CHECK}`],
    ['pushed to a list nothing awaits', `const all = []\n  all.push(${CHECK})`],
    ['pushed to a list that is only counted', `const all = []\n  all.push(${CHECK})\n  expect(all).toHaveLength(1)`],
    ['in a list nothing awaits', `const all = [${CHECK}]`],
    ['in a list that is only gone over', `const all = [${CHECK}]\n  for (const a of all) {}`],
    ['gone over as if it were a list', `for (const a of ${CHECK}) await a`],
    ['in a list that is only counted', `const all = [${CHECK}]\n  log(all.length)`],
    ['kept, and only asked for a part', `const shown = ${CHECK}\n  await shown.part`],
    ['kept, and only asked for a part by a call', `const shown = ${CHECK}\n  await shown.part()`],
    ['handed to a function that awaits all it is given as a list', `await settle(${CHECK})`, 'const settle = async (...all: unknown[]) => { await all }'],
    ['in a list that is awaited', `await [${CHECK}]`],
    ['in a list a name keeps that is awaited', `const all = [${CHECK}]\n  await all`],
    ['in a list that is pushed to and awaited', `const all = []\n  all.push(${CHECK})\n  await all`],
    ['in a list in a Promise.all', `await Promise.all([[${CHECK}]])`, undefined, `Promise.all([[${CHECK}]])`],
    ['in a list that is settled', `await Promise.resolve([${CHECK}])`, undefined, `Promise.resolve([${CHECK}])`],
    ['in a list a step returns', `await test.step('a', () => [${CHECK}])`],
    ['in a list a function returns', `await go()`, `const go = async () => { return [${CHECK.replace('page', 'other')}] }`, CHECK.replace('page', 'other')],
    ['for each of a list that is awaited', `await ['a'].map(async a => { await ${CHECK} })`, undefined, `['a'].map(async a => { await ${CHECK} })`],
    ['for each of a list that is awaited, in short', `await ['a'].map(a => ${CHECK})`],
    ['by a wait for what was there before', `let shown = Promise.resolve()\n  await shown\n  shown = ${CHECK}`],
    ['when another takes its place', `let shown = ${CHECK}\n  shown = page.goto('/a')\n  await shown`],
    ['by a wait in a function written before it', `let shown: Promise<void>\n  const later = async () => { await shown }\n  shown = ${CHECK}`],
    ['handed back and forth', `one(${CHECK})`, 'const one = (what: unknown) => { two(what) }\nconst two = (what: unknown) => { one(what) }'],
    ['in a list that is nothing', `[${CHECK}]`],
    ['handed to a function that drops it', `ignore(${CHECK})`, 'const ignore = (what: Promise<void>) => { void what }'],
    ['handed to a function that never takes it', `ignore(${CHECK})`, 'const ignore = () => {}'],
    ['handed to a function that takes whatever it is given', `ignore(${CHECK})`, 'const ignore = (...all: unknown[]) => {}'],
    ['handed to what the script does not hold', `log(${CHECK})`],
    ['in the test of an if', `if (${CHECK}) {}`],
    ['in the test of a choice', `${CHECK} ? 1 : 2`],
    ['in the test of a choice that is awaited', `await (${CHECK} ? 1 : 2)`],
    ['the first of two that must both be', `await (${CHECK} && 1)`],
    ['before something else', `await (${CHECK}, 1)`],
    ['said not to be', `const a = !${CHECK}`],
    ['compared', `const a = ${CHECK} === 1`],
    ['the first of two', `const a = ${CHECK} || 1`],
    ['in a text', `const a = \`\${${CHECK}}\``],
    ['in a Promise.all nothing awaits', `Promise.all([${CHECK}])`, undefined, `Promise.all([${CHECK}])`],
    ['returned to a list that waits for none', `['a'].forEach(a => ${CHECK})`],
    ['run by a list that waits for none', `['a'].forEach(async a => { await ${CHECK} })`, undefined, `['a'].forEach(async a => { await ${CHECK} })`],
    ['run by a list that asks if any is so', `['a'].some(async a => { await ${CHECK} })`, undefined, `['a'].some(async a => { await ${CHECK} })`],
    ['given for each of a list nothing awaits', `['a'].map(async a => { await ${CHECK} })`, undefined, `['a'].map(async a => { await ${CHECK} })`],
    ['given for each of a list, in short', `['a'].map(a => ${CHECK})`],
    ['run by name, by a list that waits for none', `['a'].forEach(go)`, `const go = async (a: string) => { await later }`, `['a'].forEach(go)`],
    ['returned to a timer', `setTimeout(() => ${CHECK}, 1)`],
  ])('not %s', (_, code, above?: string, said = CHECK) => {
    expect(found(code, above)).toEqual([said])
  })

  it('not a list of elements gone over before it is there', () => {
    expect(found("for (const row of page.locator('a').all()) { await row.click() }")).toEqual(["page.locator('a').all()"])
  })

  it('not a value that is compared in place of what it becomes', () => {
    expect(found('expect(page.title()).toBe("a")')).toEqual(['page.title()'])
    expect(found("expect(page.locator('a').isVisible()).toBeTruthy()")).toEqual(["page.locator('a').isVisible()"])
    expect(found("expect(page.locator('a').textContent()).toContain('b')")).toEqual(["page.locator('a').textContent()"])
    expect(found('expect(count(page)).toBe(1)', "const count = async (page: Page) => page.locator('a').count()")).toEqual(['count(page)'])
    expect(found('expect(n).toBe(page.title())')).toEqual(['page.title()'])
  })

  it('each place once, in order, on one line and not too long', () => {
    expect(found(`${CHECK}\n  page\n    .locator('a')\n    .click()\n  ${CHECK}`)).toEqual([CHECK, "page .locator('a') .click()", CHECK])
    const [long] = found(`page.goto('/${'a'.repeat(200)}')`)
    expect(long).toHaveLength(123)
    expect(long).toMatch(/\.\.\.$/)
    expect(describeUnawaitedCode('page.goto()')).toBe("starts page.goto() and doesn't wait for it, so it can fail later or not at all: write await before it")
  })
})

describe('the helpers that return a promise', () => {
  it('are the ones whose own source says so', () => {
    const sources = Object.entries(helpers).filter(([name]) => /_HELPER_SOURCE$/.test(name)).map(([, source]) => String(source)).join('\n')
    const named = (re: RegExp) => new Set([...sources.matchAll(re)].map(m => m[1]!))
    const all = named(/^export (?:async )?function (\w+)/gm)
    const promised = named(/^export async function (\w+)/gm)
    // Those the import fixer knows: it adds an import for each.
    const known = [...all].filter(name => ensureHelperImports(`${name}('a')\n`, 'tests/a.spec.ts').includes('import'))
    expect(known.length).toBeGreaterThan(10)
    expect([...ASYNC_HELPERS].sort()).toEqual(known.filter(name => promised.has(name)).sort())
  })
})

describe('a piece of code with the await it needs', () => {
  it.each([
    [CHECK, `await ${CHECK}`],
    ['page\n  .locator("a")\n  .waitFor()', 'await page\n  .locator("a")\n  .waitFor()'],
    ["page.waitForResponse(r => r.ok())", "await page.waitForResponse(r => r.ok())"],
    ['expect.poll(() => n).toBe(1)', 'await expect.poll(() => n).toBe(1)'],
    ['expect(async () => { go() }).toPass()', 'await expect(async () => { go() }).toPass()'],
    // Cut short.
    ['expect(async () => {\n  if (a) {', 'await expect(async () => {\n  if (a) {'],
    [`await ${CHECK}`, `await ${CHECK}`],
    ['expect(await page.title()).toBe(1)', 'expect(await page.title()).toBe(1)'],
    ['expect(n).toBe(1)', 'expect(n).toBe(1)'],
    ["throw new Error('a')", "throw new Error('a')"],
    ['assert.ok(a)', 'assert.ok(a)'],
    ['expect(ok).to.be.true', 'expect(ok).to.be.true'],
    ['first', 'first'],
    ['', ''],
  ])('%s', (code, shown) => {
    expect(withAwait(code)).toBe(shown)
  })
})
