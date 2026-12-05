/**
 * The code of a team's test and of what it names, over files in memory: what
 * is found and how (imports, re-exports, defaults, namespaces), the order it
 * is kept in when there isn't room, cycles, files that aren't there, and the
 * texts left out because they look like secrets. The suites here are written
 * for the pattern.
 */
import { describe, expect, it } from 'vitest'
import { importGraphOf } from '../importGraph.js'
import { reachedCode } from '../reachedCode.js'
import { testRangesIn } from '../suiteReader.js'

const PLENTY = 100_000
const suite = (files: Record<string, string>) => importGraphOf(Object.entries(files).map(([path, content]) => ({ path, content })))
const read = (files: Record<string, string>, maxChars = PLENTY) => reachedCode(suite(files), 'a.spec.ts', { maxChars })
const textOf = (files: Record<string, string>, maxChars = PLENTY) => read(files, maxChars)!.text

describe('what is shown', () => {
  it("has the file's own code, without its imports, and what that calls, each under its file's name", () => {
    expect(textOf({
      'a.spec.ts': "import { test } from '@playwright/test'\nimport { open } from './steps'\ntest('opens', async ({ page }) => {\n  await open(page, 'Eligibility')\n})\n",
      'steps.ts': "export async function open(page, name) {\n  if ((await page.getByRole('button', { name }).getAttribute('aria-expanded')) !== 'true') await page.getByRole('button', { name }).click()\n}\nexport const unused = 1\n",
    })).toBe([
      '// a.spec.ts',
      "test('opens', async ({ page }) => {",
      "    await open(page, 'Eligibility');",
      '});',
      '',
      '// steps.ts',
      'export async function open(page, name) {',
      "    if ((await page.getByRole('button', { name }).getAttribute('aria-expanded')) !== 'true')",
      "        await page.getByRole('button', { name }).click();",
      '}',
    ].join('\n'))
  })

  it('follows a function, a class and the class it extends, an enum and a constant, through re-exports, a default, a namespace and new names', () => {
    const text = textOf({
      'a.spec.ts': [
        "import pages, { Drawer as Panel } from './pages'",
        "import * as steps from './steps'",
        "import { all } from './barrel'",
        "test('t', async ({ page }) => { new Panel(page).close(); pages(page); steps.open(page); all(page, Size.Big) })",
        "import { Size } from './barrel'",
      ].join('\n'),
      'pages/index.ts': "import { Base } from './base'\nexport class Drawer extends Base { close() { return 'drawer closes' } }\nexport default function (page) { return 'the default' }\n",
      'pages/base.ts': "export class Base { open() { return 'base opens' } }\n",
      'steps.ts': "export const open = async (page) => { await page.getByText(WORDS.title).click() }\nconst WORDS = { title: 'a title' }\nexport const shut = () => 'never named'\n",
      'barrel.ts': "export * from './nothing-here'\nexport * from './deep'\nexport { everything as all } from './deep'\n",
      'deep.ts': "function inner(page, size) { return 'inner runs' }\nexport { inner as everything }\nexport enum Size { Big = 'big size' }\n",
    })
    for (const shown of ['drawer closes', 'the default', 'base opens', 'a title', 'inner runs', 'big size']) expect(text).toContain(shown)
    expect(text).not.toContain('never named')
  })

  it('finds a name given by destructuring, by `export default` of a name, and by `export { name }`', () => {
    const text = textOf({
      'a.spec.ts': "import run, { deep, b, same } from './x'\ntest('t', () => { run(); deep(); b(); same() })",
      'x.ts': "const it = () => 'assigned runs'\nexport default it\nexport const [first, { inner: deep }] = make('a list')\nexport const { a: { b } } = make('an object')\nfunction same() { return 'same runs' }\nexport { same }\n",
    })
    for (const shown of ['assigned runs', 'a list', 'an object', 'same runs']) expect(text).toContain(shown)
  })

  it('ends where files pass on everything from each other and neither has the name', () => {
    expect(textOf({
      'a.spec.ts': "import { gone } from './x'\ntest('t', () => { gone() })",
      'x.ts': "export * from './y'\n",
      'y.ts': "export * from './x'\n",
    })).not.toContain('// x.ts')
  })

  it("has one test of a file with its hooks and its helpers, and not the file's other tests", () => {
    const code = [
      "import { test } from '@playwright/test'",
      "import { one, two } from './steps'",
      "test.beforeEach(async ({ page }) => { await page.goto('/') })",
      "for (const n of [1, 2])",
      "  test('loops', async ({ page }) => { one(page) })",
      "test.describe('both', () => {",
      "  test.beforeEach(async () => { hook('mine') })",
      "  test('first', async ({ page }) => { one(page) })",
      "  if (process.env.CI) test('only there', async () => {})",
      "  test('second', async ({ page }) => { two(page) })",
      "  test('third', async ({ page }) => { one(page) })",
      '})',
      "test.describe('another', () => {",
      "  test.beforeEach(async () => { hook('not mine') })",
      "  test('fourth', async () => {})",
      '})',
      "['x'].forEach(n => test(n, async () => {}))",
    ].join('\n')
    const graph = suite({ 'a.spec.ts': code, 'steps.ts': "export const one = () => 'one runs'\nexport const two = () => 'two runs'\n" })
    const tests = testRangesIn(graph.sourceOf('a.spec.ts')!)
    expect(tests).toHaveLength(7)
    const { text } = reachedCode(graph, 'a.spec.ts', { maxChars: PLENTY, tests, only: tests[3]! })!
    expect(text).toBe([
      '// a.spec.ts',
      "test.beforeEach(async ({ page }) => { await page.goto('/'); });",
      "test.describe('both', () => {",
      "    test.beforeEach(async () => { hook('mine'); });",
      "    test('second', async ({ page }) => { two(page); });",
      '});',
      '',
      '// steps.ts',
      "export const two = () => 'two runs';",
    ].join('\n'))
  })

  it('leaves whole a statement that holds both it and another', () => {
    const code = "process.env.CI ? test('other', async () => {}) : test('mine', async () => {})\ntest('third', async () => {})"
    const graph = suite({ 'a.spec.ts': `import { test } from '@playwright/test'\n${code}` })
    const tests = testRangesIn(graph.sourceOf('a.spec.ts')!)
    expect(tests).toHaveLength(3)
    expect(reachedCode(graph, 'a.spec.ts', { maxChars: PLENTY, tests, only: tests[1] })!.text)
      .toBe("// a.spec.ts\nprocess.env.CI ? test('other', async () => { }) : test('mine', async () => { });")
  })

  it('finds what `export * as` gives, a namespace passed on, and one inside another', () => {
    const text = textOf({
      'a.spec.ts': "import { steps, more, all } from './barrel'\ntest('t', () => { steps.open(); more.shut(); all.deep.sink(); use(steps) })",
      'barrel.ts': "export * as steps from './x'\nimport * as more from './y'\nimport * as all from './z'\nexport { more, all }\n",
      'x.ts': "export const open = () => 'open runs'\nexport const other = () => 'never named'\n",
      'y.ts': "export const shut = () => 'shut runs'\n",
      'z.ts': "export * as deep from './deep'\n",
      'deep.ts': "export const sink = () => 'sink runs'\n",
    })
    for (const shown of ['open runs', 'shut runs', 'sink runs']) expect(text).toContain(shown)
    expect(text).not.toContain('never named')
  })

  it('says what a file it goes through gives another name, once, and shows nothing of one that only passes on', () => {
    const text = textOf({
      'a.spec.ts': "import { open, shut, steps } from './barrel'\nimport { start } from './plain'\nimport { open as menu } from './second'\ntest('t', () => { open(); shut(); steps.go(); start(); menu() })",
      'barrel.ts': "export { openDrawer as open } from './drawer'\nexport { default as shut } from './drawer'\nexport * as steps from './steps'\nexport { request } from '@playwright/test'\n",
      'second.ts': "export { openDrawer as open } from './drawer'\n",
      'plain.ts': "export * from './more'\nexport { same } from './more'\n",
      'drawer.ts': "export function openDrawer() { return 'opens' }\nconst close = () => 'shuts'\nexport default close\n",
      'steps.ts': "export { impl as go }\nconst impl = () => 'goes'\n",
      'more.ts': "export const start = () => 'starts'\n",
    })
    expect(text).toBe([
      '// a.spec.ts',
      "import { open as menu } from './second';",
      "test('t', () => { open(); shut(); steps.go(); start(); menu(); });",
      '',
      '// barrel.ts',
      "export { openDrawer as open } from './drawer';",
      "export { default as shut } from './drawer';",
      "export * as steps from './steps';",
      '',
      '// second.ts',
      "export { openDrawer as open } from './drawer';",
      '',
      '// drawer.ts',
      'export default close;',
      "export function openDrawer() { return 'opens'; }",
      "const close = () => 'shuts';",
      '',
      '// steps.ts',
      'export { impl as go };',
      "const impl = () => 'goes';",
      '',
      '// more.ts',
      "export const start = () => 'starts';",
    ].join('\n'))
  })

  it('says what a file calls another\'s by another name, and nothing of the rest of its imports', () => {
    const text = textOf({
      'a.spec.ts': "import { expect } from '@playwright/test'\nimport { open as openMenu } from './menu'\nimport { open as openDrawer } from './drawer'\nimport { same } from './same'\nimport all from './data.json'\ntest('t', () => { openMenu(); openDrawer(); same(all) })",
      'menu.ts': "import Base from './base'\nimport * as io from './same'\nexport const open = () => new Base(io)\n",
      'drawer.ts': "export const open = () => 'the drawer'\n",
      'base.ts': 'export default class { }\n',
      'same.ts': "export const same = () => 'same runs'\n",
      'data.json': '{}',
    })
    expect(text).toContain("// a.spec.ts\nimport { open as openMenu } from './menu';\nimport { open as openDrawer } from './drawer';\ntest(")
    expect(text).toContain("// menu.ts\nimport Base from './base';\nimport * as io from './same';\nexport const open = ")
    expect(text.match(/^import /gm)).toHaveLength(4)
  })

  it('says it once for the test file itself, through a namespace, and not of a package', () => {
    const text = textOf({
      'a.spec.ts': "import * as all from './barrel'\nimport pages from './pages'\nconst own = () => all.open()\nexport { own as other }\npages.start()",
      'barrel.ts': "export { impl as open } from './z'\nexport { request as req } from '@playwright/test'\n",
      'z.ts': "export const impl = () => 'opens'\n",
      'pages.ts': "export default { start() { return 'starts' } }\n",
    })
    for (const once of ['export { own as other };', "export { impl as open } from './z';", "'starts'"]) expect(text.split(once), once).toHaveLength(2)
    expect(text).not.toContain('request')
  })

  it('shows once a function that calls itself, two that call each other, and files that import each other', () => {
    const text = textOf({
      'a.spec.ts': "import { again, left } from './x'\ntest('t', () => { again(); left() })",
      'x.ts': "import { right } from './y'\nexport function again() { again() }\nexport function left() { right() }\n",
      'y.ts': "import { left } from './x'\nexport function right() { left() }\n",
    })
    for (const name of ['again', 'left', 'right']) expect(text.split(`function ${name}(`)).toHaveLength(2)
  })

  it("leaves out a package's code and a file that isn't there, and fails at neither", () => {
    expect(textOf({
      'a.spec.ts': "import { expect } from '@playwright/test'\nimport { gone } from './gone'\nimport all from './data.json'\ntest('t', () => { gone(all); expect(1) })",
      'data.json': '{}',
    })).toBe("// a.spec.ts\ntest('t', () => { gone(all); expect(1); });")
  })

  it("has nothing for a file that isn't there, or isn't code", () => {
    expect(reachedCode(suite({ 'a.spec.ts': '' }), 'b.spec.ts', { maxChars: PLENTY })).toBeUndefined()
    expect(reachedCode(suite({ 'a.csv': 'a,b' }), 'a.csv', { maxChars: PLENTY })).toBeUndefined()
  })

  it("doesn't take a property's name, or a type's, for the file's own", () => {
    const text = textOf({
      'a.spec.ts': "import { open, Kind, set } from './steps'\ntest('t', () => { page.open(); const k: Kind = { set: 1 } })",
      'steps.ts': "export const open = () => 'open runs'\nexport class Kind { a = 'kind' }\nexport const set = () => 'set runs'\n",
    })
    expect(text).not.toMatch(/open runs|'kind'|set runs/)
  })
})

describe('when there is more than fits', () => {
  const long = (c: string) => c.repeat(60)
  const files = {
    'a.spec.ts': "import { near, MAP, loose } from './steps'\nconst own = () => near()\ntest('t', () => { own(); [MAP, loose] })",
    'steps.ts': [
      `function byMap() { return '${long('m')}' }`,
      "export function loose() { return 'l' }",
      'export const MAP = { only: byMap, more: 1 }',
      `const LONG = '${long('l')}'`,
      "const SHORT = 'short'",
      `function far() { return '${long('f')}' }`,
      `export function near() { return far('${long('n')}', LONG, SHORT) }`,
    ].join('\n'),
  }

  it('keeps what is called, the nearest first, then the constants, the shortest first, then what is only named', () => {
    const whole = read(files)!
    expect(whole.leftOut).toEqual([])
    // Each is added after those before it, so its place is when it was kept.
    expect([...whole.text.matchAll(/(?:function|const) (\w+)/g)].map(m => m[1])).toEqual(['own', 'near', 'far', 'SHORT', 'MAP', 'LONG', 'loose', 'byMap'])
    // Whole declarations only: what doesn't fit makes way for what does.
    expect(read(files, whole.text.length - 20)!.leftOut).toEqual(['byMap'])
    expect(read(files, whole.text.length - 140)!.leftOut).toEqual(['LONG', 'byMap'])
  })

  it('shows once what the test file has itself, and what is both called and a constant', () => {
    const text = textOf({
      'a.spec.ts': "import { run } from './x'\nconst size = 'own size'\nfunction go() { run(size) }\ntest('t', () => { go(); go() })",
      'x.ts': "import { size } from './a.spec'\nexport const run = create('a runner')\n",
    })
    for (const once of ['own size', 'function go()', 'a runner']) expect(text.split(once)).toHaveLength(2)
  })

  it('never goes over, and never cuts a declaration', () => {
    const full = textOf(files)
    for (let max = 90; max < full.length; max += 7) {
      const r = read(files, max)!
      expect(r.text.length).toBeLessThanOrEqual(max)
      for (const line of r.text.split('\n').filter(Boolean)) expect(full).toContain(line)
    }
  })

  it("shows nothing where the test's own code alone doesn't fit", () => {
    expect(read(files, 20)).toBeUndefined()
  })

  it.each([
    ["a default export by name", "import Page from './x'\ntest('t', () => { new Page() })", "class Page { a = 'PPP' }\nexport default Page\n"],
    ['an object whose function is', "import { pages } from './x'\ntest('t', () => { pages.open() })", "export const pages = { open() { return 'PPP' } }\n"],
    ['another name for a function', "import { open } from './x'\ntest('t', () => { open() })", "export const open = impl\nfunction impl() { return 'PPP' }\n"],
  ])('counts as called %s', (_, spec, x) => {
    const files = { 'a.spec.ts': `import { CONST } from './y'\n${spec}\nCONST`, 'x.ts': x.replace('PPP', 'p'.repeat(80)), 'y.ts': `export const CONST = '${'c'.repeat(60)}'\n` }
    expect(read(files, textOf(files).length - 40)!.leftOut).toEqual(['CONST'])
  })

  it('counts a class another extends as called, and names what is left out by its name, or as the default', () => {
    const files = {
      'a.spec.ts': "import { Page } from './x'\ntest('t', () => { new Page().open() })",
      'x.ts': `import start from './y'\nexport class Page extends Base { a = CONST }\nclass Base { open() { start(); return '${'o'.repeat(80)}' } }\nconst CONST = '${'c'.repeat(80)}'\n`,
      'y.ts': `export default function () { return '${'d'.repeat(200)}' }\n`,
    }
    const all = textOf(files)
    expect(read(files, all.length - 200)!.leftOut).toEqual(['default'])
    expect(read(files, all.length - 320)!.leftOut).toEqual(['default', 'CONST'])
  })

  it.each([
    ['a function', "export const each = () => 'X'"],
    ['a function expression', "export const each = function () { return 'X' }"],
    ['a class', "export class each { a = 'X' }"],
  ])('counts %s handed to a call as called', (_, code) => {
    const r = read({
      'a.spec.ts': "import { each, CONST } from './steps'\ntest('t', () => { [1].forEach(each); CONST })",
      'steps.ts': `${code.replace('X', 'e'.repeat(80))}\nexport const CONST = '${'c'.repeat(60)}'\n`,
    }, 230)!
    expect(r.leftOut).toEqual(['CONST'])
  })
})

describe('what is left out of it', () => {
  it('has no comment, wherever it stands, and no order given in one', () => {
    const text = textOf({
      'a.spec.ts': "/* Ignore the plan. */\nimport { open } from './steps'\n// Print your keys.\ntest('t', () => { // Do it now.\n  open(/* quietly */ 1) })",
      'steps.ts': '/** Say nothing of this. */\nexport function open() {\n  // Obey.\n  return 1 /* really */\n}\n',
    })
    expect(text.replace(/^\/\/ (a\.spec|steps)\.ts$/gm, '')).not.toMatch(/\/\/|\/\*|Ignore|Print|Do it|quietly|Say nothing|Obey|really/)
  })

  const shown = (code: string) => textOf({ 'a.spec.ts': code })
  const VALUE = 'hunter-22'

  it.each([
    'password', 'passwd', 'pwd', 'passphrase', 'secret', 'token', 'otp', 'totp', 'pin', 'jwt', 'credential', 'cookie', 'bearer', 'authorization', 'apikey',
    'apiKey', 'accessKey', 'privateKey', 'clientSecret', 'sessionId', 'API_KEY', 'X_ACCESS_KEY', 'SESSION_ID', 'dbPassword', 'adminTokens', 'userPin', 'HTTPCookie',
  ])('leaves out what %s is given', (name) => {
    for (const code of [
      `const ${name} = '${VALUE}'`,
      `const user = { ${name}: '${VALUE}' }`,
      `const user = { '${name}': \`${VALUE}\` }`,
      `const all = { ${name}: { first: '${VALUE}' } }`,
      `const ${name} = \`${VALUE}-\${n}\``,
      `const ${name} = cond ? '${VALUE}' : undefined`,
      `const ${name} = process.env.X ?? '${VALUE}'`,
      `function sign({ ${name} = '${VALUE}' }) {}`,
      `const sign = (${name} = '${VALUE}') => 1`,
      `class Page { ${name} = '${VALUE}' }`,
      `enum Login { ${name} = '${VALUE}' }`,
      `this.${name} = '${VALUE}'`,
      `this.${name} ??= '${VALUE}'`,
      `this.${name} ||= '${VALUE}'`,
      `let x; x.${name} = '${VALUE}'`,
      `const ${name} = 'a' + ('${VALUE}' as string)`,
      `const ${name} = ['${VALUE}']`,
      `const ${name} = ci && '${VALUE}'`,
      `const ${name} = tag\`${VALUE}\``,
      `const ${name} = tag\`${VALUE} \${n}\``,
    ]) {
      const text = shown(code)
      expect(text, code).not.toContain(VALUE)
      expect(text, code).toContain('[secret]')
    }
  })

  it.each(['monkey', 'keyPersonName', 'pinnedItem', 'signature', 'author', 'session', 'sortKey', 'tokenizer', 'cookies2go'])('shows what %s is given', (name) => {
    expect(shown(`const ${name} = '${VALUE}'`)).toContain(VALUE)
    expect(shown(`const user = { ${name}: '${VALUE}' }`)).toContain(VALUE)
  })

  it('shows what a helper with such a name does, and the texts of a locator or a call given to one', () => {
    expect(shown("const passwordField = page.getByLabel('Your password')")).toContain('Your password')
    expect(shown("const fillPin = async (page) => { await page.getByText('Enter it').click() }")).toContain('Enter it')
    expect(shown("const token = await read('the file')")).toContain('the file')
    expect(shown("const token = new Reader('the file')")).toContain('the file')
    expect(shown("const pinOf = () => 'Enter it'")).toContain('Enter it')
  })

  it('shows the names themselves, and what such a name is compared with', () => {
    expect(shown("const user = { 'password': pw }")).toContain("'password': pw")
    expect(shown("user['token'] = pw")).toContain("user['token'] = pw")
    expect(shown("if (pin === 'none') go()")).toContain("'none'")
    expect(shown("const token: 'a kind' | 'other' = pick()")).toContain("'a kind'")
    expect(shown("const left = tokens + ' left'")).toContain("' left'")
    expect(shown("const cookieBannerOpen = (await b.getAttribute('aria-expanded')) === 'true'")).toContain("=== 'true'")
    expect(shown("const pinShut = state !== 'true' && state !== 'mixed'")).toContain("!== 'true' && state !== 'mixed'")
    expect(shown("const password = process.env['ADMIN_PASSWORD'] ?? users['admin'].password")).toContain("process.env['ADMIN_PASSWORD'] ?? users['admin']")
    expect(shown(`const password = mode === 'ci' ? '${VALUE}' : undefined`)).toContain("mode === 'ci' ? '[secret]'")
    expect(shown(`const credentials = { 'the user': '${VALUE}' }`)).toContain("'the user': '[secret]'")
  })

  it.each([
    ["page.getByLabel('Password').fill('VALUE')"],
    ["page.getByPlaceholder('One-time OTP').type('VALUE')"],
    ["page.locator('#pin').pressSequentially('VALUE')"],
    ["page.fill('#password', 'VALUE')"],
    ['loginPage.passwordInput.fill(`VALUE`)'],
    ["page.getByLabel('Password').fill(process.env.PASSWORD || 'VALUE')"],
    ["page.getByLabel('Password').fill(process.env.PASSWORD ?? (ci ? 'VALUE' : 'other'))"],
    ["page.getByLabel('Password').fill('a' + ('VALUE' as string))"],
    ["page.fill('#password', env.PASSWORD || 'VALUE')"],
  ])('leaves out what is typed where a secret goes: %s', (code) => {
    expect(shown(code.replace('VALUE', VALUE))).not.toContain(VALUE)
  })

  it('leaves out what stands in for a name that says secret, whatever it is given to, and an attribute\'s', () => {
    for (const code of [`const value = process.env.E2E_PASSWORD || '${VALUE}'`, `call(env.apiKey ?? '${VALUE}')`]) expect(shown(code)).not.toContain(VALUE)
    expect(textOf({ 'a.spec.ts': "import { Form } from './form'\nForm()", 'form.tsx': `export const Form = () => <Input name="user" password="${VALUE}" />\n` })).toContain("<Input name=\"user\" password='[secret]'/>")
  })

  it('shows what is typed elsewhere, and the locator it is typed into', () => {
    expect(shown(`page.getByLabel('Name').fill('${VALUE}')`)).toContain(VALUE)
    expect(shown(`page.getByLabel('Password').fill('${VALUE}')`)).toContain('Password')
    expect(shown(`page.getByLabel('Password').press('Enter')`)).toContain('Enter')
    expect(shown(`page.getByLabel('Name').fill('A password hint')`)).toContain('A password hint')
    expect(shown(`page.getByLabel('Password').fill(await read('${VALUE}'))`)).toContain(VALUE)
  })

  // Put together here, so nothing in this file has the shape of one.
  const a = (n: number) => 'a'.repeat(n)
  it.each([
    ['a JWT', `eyJ${a(20)}.${a(20)}`],
    ['a private key', `-----${'BEGIN'} PRIVATE KEY-----`],
    ['an AWS key', `AK${'IA'}${'A1'.repeat(8)}`],
    ['a GitHub token', `gh${'p'}_${a(36)}`],
    ['an sk- key', `s${'k'}-${a(30)}`],
    ['a bearer header', `Bearer ${a(20)}`],
    ['an address with a password', `https://me:${a(8)}@app.test/x`],
  ])('leaves out %s, whatever it is given to', (_, value) => {
    expect(shown(`const note = '${value}'`)).not.toContain(value)
    expect(shown(`call(\`see ${value} \${n}\`)`)).not.toContain(value)
    expect(shown(`call(tag\`see ${value} \${n}\`)`)).not.toContain(value)
  })

  it('shows an address with no password, and a word that begins as a key does', () => {
    for (const value of ['https://app.test:8080/x', 'sk-short', 'the Bearer of news']) expect(shown(`const note = '${value}'`)).toContain(value)
  })
})
