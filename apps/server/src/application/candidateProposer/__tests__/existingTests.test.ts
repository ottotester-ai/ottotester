/**
 * A suite as a document's parts and text, and what one read round gives
 * the proposer: one part per test or per file, a file that can't be read
 * as one part with its reason, and each round's tests with the code they
 * reach, every file once, how many tests it holds, and the ones whose code
 * didn't all fit. Pure, so no database or model is involved.
 */
import { describe, expect, it } from 'vitest'
import { existingTestParts, existingTestsRoundSource, existingTestsText, firstNotSaved, roundConfigText, roundFrameLength } from '../existingTests.js'
import { SOURCE_TEXT_MAX_CHARS, sourceTextLimit } from '../sourceText.js'
import { readSuiteForProposals, type SuiteForProposals } from '@server/infrastructure/playwright/suiteReader.js'

const SUITE: SuiteForProposals = {
  topFolder: 'suite',
  config: 'playwright.config.ts',
  testFiles: [
    { path: 'e2e/login.spec.ts', blocks: [{ index: 0, title: 'signs in', inLoop: false }, { index: 1, title: 'signs in as ${role}', inLoop: true }] },
    { path: 'e2e/broken.spec.ts', blocks: [], unreadable: "can't be read: line 3 isn't valid TypeScript." },
  ],
  files: [],
  envFilesLeftOut: [],
}

describe('a suite as parts', () => {
  it('makes one part per test, naming its file and place, and one for a file it cannot read, with the reason', () => {
    const parts = existingTestParts(SUITE, 'block')
    expect(parts.map(p => [p.title, p.sourceKey, p.sourceTest, p.unreadReason, p.unreadBy])).toEqual([
      ['signs in', 'test:e2e/login.spec.ts#0', { file: 'e2e/login.spec.ts', block: 0, title: 'signs in' }, undefined, undefined],
      ['signs in as ${role}', 'test:e2e/login.spec.ts#1', { file: 'e2e/login.spec.ts', block: 1, title: 'signs in as ${role}' }, undefined, undefined],
      ['e2e/broken.spec.ts', 'file:e2e/broken.spec.ts', { file: 'e2e/broken.spec.ts' }, "It can't be read: line 3 isn't valid TypeScript.", 'reader'],
    ])
    expect(new Set(parts.map(p => p.id)).size).toBe(3)
  })

  it("keeps one part per test of a file whose tests are known, each with the file's reason", () => {
    const missing: SuiteForProposals = {
      ...SUITE,
      testFiles: [{ path: 'e2e/apply.spec.ts', blocks: [{ index: 0, title: 'fills a', inLoop: false }, { index: 1, title: 'fills b', inLoop: false }], unreadable: "uses helpers/fill, which isn't in the zip." }],
    }
    expect(existingTestParts(missing, 'block').map(p => [p.title, p.unreadReason, p.unreadBy])).toEqual([
      ['fills a', "It uses helpers/fill, which isn't in the zip.", 'reader'],
      ['fills b', "It uses helpers/fill, which isn't in the zip.", 'reader'],
    ])
  })

  it('keeps the import a test lacks on its part', () => {
    const missing: SuiteForProposals = {
      ...SUITE,
      testFiles: [
        { path: 'e2e/apply.spec.ts', blocks: [{ index: 0, title: 'fills a', inLoop: false }], unreadable: "uses @pages/fill, which couldn't be found in the zip.", missingImport: '@pages/fill' },
        { path: 'e2e/kit.spec.ts', blocks: [], unreadable: "gets its test function from @acme/test-kit, which OttoTester can't read." },
      ],
    }
    expect(existingTestParts(missing, 'block').map(p => [p.title, p.unreadReason, p.missingImport])).toEqual([
      ['fills a', "It uses @pages/fill, which couldn't be found in the zip.", '@pages/fill'],
      ['e2e/kit.spec.ts', "It gets its test function from @acme/test-kit, which OttoTester can't read.", undefined],
    ])
  })

  it('makes one part for a file whose tests a helper sets up, and says so in the text', () => {
    const helped: SuiteForProposals = { ...SUITE, testFiles: [{ path: 'e2e/forms/apply.spec.ts', blocks: [] }] }
    expect(existingTestParts(helped, 'block').map(p => [p.sourceKey, p.unreadReason])).toEqual([['file:e2e/forms/apply.spec.ts', undefined]])
    expect(existingTestsText('suite.zip', helped, 'block')).toContain("e2e/forms/apply.spec.ts\n  Its tests are set up by a helper it uses, so they're read as one.")
  })

  it('makes one part per test file when each file is one proposed test', () => {
    expect(existingTestParts(SUITE, 'file').map(p => [p.title, p.sourceKey])).toEqual([
      ['e2e/login.spec.ts', 'file:e2e/login.spec.ts'],
      ['e2e/broken.spec.ts', 'file:e2e/broken.spec.ts'],
    ])
  })

  it('writes the list of tests as the document text', () => {
    expect(existingTestsText('suite.zip', SUITE, 'block')).toBe([
      'Existing Playwright tests from suite.zip: 3 tests in 2 files, one proposed test for each test.',
      '',
      'e2e/login.spec.ts',
      '  - signs in',
      '  - signs in as ${role} (repeats for each item)',
      '',
      'e2e/broken.spec.ts',
      "  It can't be read: line 3 isn't valid TypeScript.",
      '',
    ].join('\n'))
  })
})

describe("a round's code", () => {
  const files = [
    { path: 'e2e/login.spec.ts', content: "import { signIn } from './pages/login'\nimport '../data/logo.png'\n// @scenario: Sign in\ntest('signs in', () => signIn())\n", encoding: 'utf8' },
    { path: 'e2e/search.spec.ts', content: "import { signIn } from './pages/login'\ntest('finds', () => signIn())\n", encoding: 'utf8' },
    { path: 'e2e/pages/login.ts', content: 'export const signIn = () => 1\n', encoding: 'utf8' },
    { path: 'features/login.feature', content: 'Feature: Login\n  Scenario: Sign in\n', encoding: 'utf8' },
    { path: 'features/other.feature', content: 'Feature: Other\n  Scenario: Something else\n', encoding: 'utf8' },
    { path: 'data/logo.png', content: 'iVBORw0KGgo=', encoding: 'base64' },
  ]

  it('numbers the tests as the read does, then gives each file they need once, with the feature naming their scenario', () => {
    const { count, text, codeLeftOut } = existingTestsRoundSource(files, [
      { index: 4, part: { title: 'signs in', sourceTest: { file: 'e2e/login.spec.ts', block: 0, title: 'signs in' } } },
      { index: 5, part: { title: 'e2e/search.spec.ts', sourceTest: { file: 'e2e/search.spec.ts' } } },
    ], { maxChars: 1_000 })
    expect(count).toBe(2)
    expect(text).toContain('Part 4: in e2e/login.spec.ts, test number 1, "signs in".')
    expect(text).toContain('Part 5: the whole file e2e/search.spec.ts.')
    expect(text!.match(/### e2e\/pages\/login\.ts/g)).toHaveLength(1)
    expect(text).toContain('### features/login.feature')
    expect(text).not.toContain('features/other.feature')
    expect(text).not.toContain('### data/logo.png')
    expect(codeLeftOut).toEqual([])
  })

  describe('how much it holds', () => {
    const MAX = 10_000
    /** A test whose whole code is `chars` long, in its own file and the helpers named. */
    const spec = (name: string, rest = '') => ({ path: `e2e/${name}.spec.ts`, content: `import { test } from '@playwright/test'\n${rest}test('${name}', () => {})\n`, encoding: 'utf8' })
    const code = (path: string, chars: number, start = '') => ({ path, content: start + 'x'.repeat(chars - start.length), encoding: 'utf8' })
    const parts = (...names: string[]) => names.map((n, k) => ({ index: 7 + k, part: { title: n, sourceTest: { file: `e2e/${n}.spec.ts`, block: 0, title: n } } }))
    const round = (all: Parameters<typeof existingTestsRoundSource>[0], names: string[], maxChars = MAX) => existingTestsRoundSource(all, parts(...names), { maxChars })
    /** A file as the round sends it, its name and fences included. */
    const own = (...files: Array<{ path: string; content: string }>) => files.reduce((n, f) => n + ['', `### ${f.path}`, '```', f.content, '```'].join('\n').length, 0)
    const helped = (name: string, chars: number) => [spec(name, `import './${name}-help'\n`), code(`e2e/${name}-help.ts`, chars)]

    it('takes every test whose code fits together, and ends before one that does not', () => {
      const all = [...helped('a', 3_000), ...helped('b', 3_000), ...helped('c', 3_000)]
      expect(round(all, ['a', 'b', 'c'])).toMatchObject({ count: 3, codeLeftOut: [] })
      expect(round(all, ['a', 'b', 'c'], own(...all))).toMatchObject({ count: 3, codeLeftOut: [] })
      const two = round(all, ['a', 'b', 'c'], own(...all) - 1)
      expect(two).toMatchObject({ count: 2, codeLeftOut: [] })
      expect(two.text).toContain('Part 8: in e2e/b.spec.ts')
      expect(two.text).toContain('### e2e/b-help.ts\n```')
      expect(two.text).not.toContain('c.spec.ts')
      expect(two.text).not.toContain('Left out')
    })

    it('counts a file two tests share once, and a feature a test names', () => {
      const shared = [spec('a', "import './big'\n"), spec('b', "import './big'\n"), code('e2e/big.ts', 9_000)]
      expect(round(shared, ['a', 'b'])).toMatchObject({ count: 2, codeLeftOut: [] })
      const told = [spec('a'), spec('b', '// @scenario: Long one\n'), code('features/long.feature', 9_950, 'Scenario: Long one\n')]
      expect(round(told, ['a', 'b'])).toMatchObject({ count: 1, codeLeftOut: [] })
    })

    it('reads a test over the limit alone, so what each test gets never depends on the ones read with it', () => {
      const all = [...helped('a', 3_000), ...helped('big', 20_000), ...helped('c', 3_000), ...helped('big2', 20_000)]
      expect(round(all, ['a', 'big', 'c'])).toMatchObject({ count: 1, codeLeftOut: [] })
      const cut = round(all, ['big', 'c', 'a'])
      expect(cut).toMatchObject({ count: 1, codeLeftOut: [7] })
      expect(cut.text).toContain('### e2e/big-help.ts\n(Left out: the code for this round is too long.)')
      expect(cut.text).toContain("test('big'")
      expect(round(all, ['c', 'big2'])).toMatchObject({ count: 1, codeLeftOut: [] })
      // Two over the limit: each as if the other weren't there.
      expect(round(all, ['big', 'big2'])).toEqual(round(all, ['big']))
    })

    it('reads tests of one file together, since they need the same code, however long it is', () => {
      const block = (name: string, n: number) => ({ index: 7 + n, part: { title: `${name} ${n}`, sourceTest: { file: `e2e/${name}.spec.ts`, block: n, title: `${name} ${n}` } } })
      const all = [...helped('big', 20_000), ...helped('c', 3_000), code('e2e/huge.spec.ts', MAX + 1)]
      const two = existingTestsRoundSource(all, [block('big', 0), block('big', 1), block('c', 2)], { maxChars: MAX })
      expect(two).toMatchObject({ count: 2, codeLeftOut: [7, 8] })
      // The code is what one of them gets alone.
      const codeOf = (r: typeof two) => r.text!.slice(r.text!.indexOf('## The code'))
      expect(codeOf(two)).toBe(codeOf(existingTestsRoundSource(all, [block('big', 0)], { maxChars: MAX })))
      expect(existingTestsRoundSource(all, [block('huge', 0), block('huge', 1), block('c', 2)], { maxChars: MAX })).toEqual({ count: 2, text: null, codeLeftOut: [7, 8], checks: new Map() })
      // One of a file already in the round, after another file's: still all of it fits, or the round ends.
      expect(existingTestsRoundSource(all, [block('c', 0), block('big', 1), block('c', 2)], { maxChars: MAX })).toMatchObject({ count: 1, codeLeftOut: [] })
    })

    it('keeps the files nearest a test over the limit, and a small one after a large one', () => {
      const all = [
        spec('deep', "import './near'\n"),
        code('e2e/near.ts', 4_000, "import './far'\nimport './last'\n//"),
        code('e2e/far.ts', 8_000),
        code('e2e/last.ts', 2_000),
      ]
      const { text, codeLeftOut } = round(all, ['deep'])
      expect(codeLeftOut).toEqual([7])
      expect(text).toContain('### e2e/near.ts\n```')
      expect(text).toContain('### e2e/far.ts\n(Left out')
      expect(text).toContain('### e2e/last.ts\n```')
      // Counted with their names, the one left out too: one character short, and the last one is out.
      const kept = own(all[0]!, all[1]!, all[3]!) + '\n### e2e/far.ts\n(Left out: the code for this round is too long.)'.length
      expect(round(all, ['deep'], kept).text).toContain('### e2e/last.ts\n```')
      expect(round(all, ['deep'], kept - 1).text).toContain('### e2e/last.ts\n(Left out')
      const told = [spec('told', '// @scenario: Long one\n'), code('features/long.feature', 20_000, 'Scenario: Long one\n')]
      expect(round(told, ['told'])).toMatchObject({ count: 1, codeLeftOut: [7] })
      expect(round(told, ['told']).text).toContain('### features/long.feature\n(Left out')
    })

    it('never sends a test whose own file does not fit, or one when there is no room', () => {
      const all = [code('e2e/huge.spec.ts', MAX + 1), spec('a')]
      expect(round(all, ['huge', 'a'])).toEqual({ count: 1, text: null, codeLeftOut: [7], checks: new Map() })
      const fits = code('e2e/huge.spec.ts', MAX - 200)
      expect(round([fits], ['huge'], own(fits))).toMatchObject({ count: 1, codeLeftOut: [] })
      expect(round([fits], ['huge'], own(fits) - 1)).toMatchObject({ count: 1, text: null })
      for (const none of [0, -5]) expect(round(all, ['a'], none)).toEqual({ count: 1, text: null, codeLeftOut: [7], checks: new Map() })
      // The one before it is sent without it.
      expect(round(all, ['a', 'huge'])).toMatchObject({ count: 1, codeLeftOut: [] })
      expect(existingTestsRoundSource(all, [], { maxChars: MAX }).count).toBe(0)
    })
  })

  it("is what the model has room for, less the prompt around it, and never more than the most", () => {
    // A model that takes 128,000 tokens, with a prompt of 8,080 characters.
    expect(sourceTextLimit(238_080, 8_080)).toBe(230_000)
    // One that takes 200,000, or 1,000,000: the most, until the prompt is long.
    expect(SOURCE_TEXT_MAX_CHARS).toBe(400_000)
    expect(sourceTextLimit(418_080, 18_080)).toBe(400_000)
    expect(sourceTextLimit(418_080, 18_100)).toBe(399_980)
    expect(sourceTextLimit(2_418_080, 0)).toBe(400_000)
    expect(sourceTextLimit(-20, 4)).toBe(-24)
  })

  it('is never over its limit in all, its list of tests and the config included', () => {
    const files = ['a', 'b', 'c'].map(n => ({ path: `e2e/${n}.spec.ts`, content: `test('${n}', () => {})\n${'x'.repeat(500)}`, encoding: 'utf8' }))
    const parts = ['a', 'b', 'c'].map((n, k) => ({ index: k, part: { title: n, sourceTest: { file: `e2e/${n}.spec.ts`, block: 0, title: n } } }))
    const config = { path: 'playwright.config.ts', content: 'export default {}', encoding: 'utf8' }
    const configText = roundConfigText([config])
    const all = [...files, config]
    const frame = roundFrameLength(parts, configText, all.length)
    const round = (limit: number) => existingTestsRoundSource(all, parts, { maxChars: limit - frame, configText })
    const whole = round(1_000_000)
    expect(whole).toMatchObject({ count: 3, codeLeftOut: [] })
    // Whole within its limit: at the size it has, and as many of its tests as fit below that.
    let smallest = whole.text!.length
    for (let limit = whole.text!.length + all.length; limit > 700; limit -= 3) {
      const r = round(limit)
      if (r.text === null) break
      expect(r.text.length).toBeLessThanOrEqual(limit)
      if (r.count === 3) smallest = limit
    }
    // Little room is kept back for nothing: a line for each file it may hold.
    expect(smallest - whole.text!.length).toBeLessThanOrEqual(all.length)
    expect(round(smallest - 3).count).toBeLessThan(3)
  })

  it("holds all of a test's code in just its size, files shorter than their names among them", () => {
    const helpers = ['a', 'b', 'c'].map(n => ({ path: `e2e/helpers/${n}.ts`, content: 'x', encoding: 'utf8' }))
    const spec = "import './helpers/a'\nimport './helpers/b'\nimport './helpers/c'\ntest('a', () => {})\n"
    const all = [{ path: 'e2e/a.spec.ts', content: spec, encoding: 'utf8' }, ...helpers]
    const parts = [{ index: 0, part: { title: 'a', sourceTest: { file: 'e2e/a.spec.ts', block: 0, title: 'a' } } }]
    const size = all.reduce((n, f) => n + ['', `### ${f.path}`, '```', f.content, '```'].join('\n').length, 0)
    expect(existingTestsRoundSource(all, parts, { maxChars: size })).toMatchObject({ count: 1, codeLeftOut: [] })
    expect(existingTestsRoundSource(all, parts, { maxChars: size - 1 })).toMatchObject({ text: null })
  })

  it('is never over its limit when files are left out, each named, and keeps the test its own file', () => {
    const helpers = Array.from({ length: 4 }, (_, i) => ({ path: `e2e/helpers/a-rather-long-name-${i}.ts`, content: 'x'.repeat(100 + 90 * i), encoding: 'utf8' }))
    const all = [
      { path: 'e2e/a.spec.ts', content: `${helpers.map((_, i) => `import './helpers/a-rather-long-name-${i}'`).join('\n')}\ntest('a', () => {})\n`, encoding: 'utf8' },
      ...helpers,
    ]
    const parts = [{ index: 0, part: { title: 'a', sourceTest: { file: 'e2e/a.spec.ts', block: 0, title: 'a' } } }]
    const frame = roundFrameLength(parts, '', all.length)
    const round = (limit: number) => existingTestsRoundSource(all, parts, { maxChars: limit - frame })
    const whole = round(1_000_000)
    expect(whole.codeLeftOut).toEqual([])
    const seen = new Set<number>()
    for (let limit = whole.text!.length + all.length; limit > 0; limit -= 2) {
      const r = round(limit)
      if (r.text === null) continue
      expect(r.text.length).toBeLessThanOrEqual(limit)
      expect(r.text).toContain('### e2e/a.spec.ts\n```')
      const named = [...r.text.matchAll(/### (\S+)\n\(Left out/g)].map(m => m[1])
      seen.add(named.length)
      // Every file is there once, whole or named.
      for (const h of helpers) expect(r.text.split(`### ${h.path}\n`)).toHaveLength(2)
      expect(r.codeLeftOut).toEqual(named.length > 0 ? [0] : [])
    }
    expect([...seen].sort()).toEqual([0, 1, 2, 3, 4])
  })

  it('gives a test its helpers when the zip held only the tests folder, from the saved files and the folder they came in', () => {
    const suite = readSuiteForProposals(new Map(Object.entries({
      'tests/e2e/orders/cancel.spec.ts': "import { test } from '@playwright/test'\nimport { openOrder } from 'tests/e2e/helpers/orders'\ntest('cancels an order', async () => { openOrder() })\n",
      'tests/e2e/helpers/orders.ts': "import { orderLabel } from 'tests/e2e/helpers/labels'\nexport const openOrder = () => orderLabel\n",
      'tests/e2e/helpers/labels.ts': "export const orderLabel = 'Cancelled'\n",
    }).map(([p, c]) => [p, Buffer.from(c)])))
    const parts = existingTestParts(suite, 'block').map((part, index) => ({ index, part }))
    expect(parts).toHaveLength(1)
    const { text } = existingTestsRoundSource(suite.files, parts, { maxChars: 1_000, topFolder: suite.topFolder! })
    expect(text).toContain("### e2e/helpers/labels.ts\n```\nexport const orderLabel = 'Cancelled'")
    // Without the folder they came in, the same files lead nowhere.
    expect(existingTestsRoundSource(suite.files, parts, { maxChars: 1_000 }).text).not.toContain('labels.ts')
  })
})

describe('the files a model says it lacked', () => {
  it('names the first the document doesn\'t hold, however the model wrote it', () => {
    const saved = ['e2e/pages/login.ts', 'e2e/helpers/index.ts', 'data/users.json']
    expect(firstNotSaved(['./pages/login', 'e2e/pages/login.ts', 'tests/e2e/pages/login', 'helpers', 'data/users.json'], saved)).toBeNull()
    expect(firstNotSaved(['pages/login', 'helpers/fill'], saved)).toBe('helpers/fill')
    expect(firstNotSaved(['', ' @acme/kit '], saved)).toBe('@acme/kit')
    expect(firstNotSaved([], saved)).toBeNull()
  })
})

describe("a round's checks", () => {
  const SPEC = [
    "import { test, expect } from '@playwright/test'",
    "import { signIn } from './pages/login'",
    "test.beforeEach(async ({ page }) => { await expect(page).toHaveTitle('Before') })",
    "test('first', async ({ page }) => { await signIn(page); await expect(page).toHaveTitle('One') })",
    "test('second', async ({ page }) => { if (page) { await expect(page).toHaveTitle('Sometimes') } await expect(page).toHaveTitle('Two') })",
    '',
  ].join('\n')
  const files = [
    { path: 'e2e/login.spec.ts', content: SPEC, encoding: 'utf8' },
    { path: 'e2e/pages/login.ts', content: "import { expect } from '@playwright/test'\n// expect(page).toHaveTitle('a comment')\nexport const signIn = async page => { if (!page) throw new Error('none'); await expect(page).toHaveTitle('In') }\n", encoding: 'utf8' },
    { path: 'e2e/other.spec.ts', content: "import { test, expect } from '@playwright/test'\ntest('other', async ({ page }) => { await expect(page).toHaveTitle('Other') })\n", encoding: 'utf8' },
    { path: 'data/notes.txt', content: "expect(page).toHaveTitle('a note')", encoding: 'utf8' },
  ]
  const part = (index: number, file: string, block?: number) => ({ index, part: { title: 't', sourceTest: { file, ...(block !== undefined ? { block } : {}), title: 't' } } })
  const round = (parts: ReturnType<typeof part>[], all = files, maxChars = 10_000) => existingTestsRoundSource(all, parts, { maxChars })
  const codes = (checks: ReadonlyMap<number, { code: string }> | undefined) => [...checks ?? []].map(([n, c]) => `${n} ${c.code}`)

  it('numbers every check of the code sent, where it starts, and nothing in a comment or a data file', () => {
    const { text } = round([part(0, 'e2e/login.spec.ts', 0)])
    expect(text).toContain("await /* check 1 */ expect(page).toHaveTitle('Before')")
    expect(text).toContain("await /* check 2 */ expect(page).toHaveTitle('One')")
    expect(text).toContain("if (!page) /* check 6 */ throw new Error('none'); await /* check 7 */ expect(page).toHaveTitle('In')")
    expect(text).toContain("// expect(page).toHaveTitle('a comment')")
    // Taking the numbers out gives each file as it is.
    expect(text!.replace(/\/\* check \d+ \*\/ /g, '')).toContain(SPEC)
  })

  it('gives a check the same number whatever it is read beside', () => {
    const number = (text: string | null) => /\/\* check (\d+) \*\/ expect\(page\)\.toHaveTitle\('Other'\)/.exec(text!)![1]
    expect(number(round([part(0, 'e2e/other.spec.ts', 0)]).text)).toBe('5')
    expect(number(round([part(0, 'e2e/login.spec.ts', 0), part(1, 'e2e/other.spec.ts', 0)]).text)).toBe('5')
    expect(number(round([part(1, 'e2e/other.spec.ts', 0)], [...files].reverse()).text)).toBe('5')
  })

  it("knows each test's own checks, and the ones in the rest of its code", () => {
    const { checks } = round([part(3, 'e2e/login.spec.ts', 0), part(4, 'e2e/login.spec.ts', 1), part(5, 'e2e/other.spec.ts', 0)])
    expect(codes(checks.get(3)!.own)).toEqual(["2 await expect(page).toHaveTitle('One')"])
    expect(codes(checks.get(4)!.own)).toEqual(["3 await expect(page).toHaveTitle('Sometimes')", "4 await expect(page).toHaveTitle('Two')"])
    expect([...checks.get(4)!.own.values()].map(c => c.optional)).toEqual([true, false])
    expect([...checks.get(3)!.known.keys()]).toEqual([1, 2, 6, 7])
    expect([...checks.get(4)!.known.keys()]).toEqual([1, 3, 4, 6, 7])
    // Another file's checks, sent in the same round, aren't this test's.
    expect([...checks.get(5)!.known.keys()]).toEqual([5])
  })

  it("leaves out only its own file's other tests, wherever they stand in it", () => {
    const helper = { path: 'e2e/pages/login.ts', content: `${' '.repeat(SPEC.indexOf("test('second'") + 5)}expect(page).toHaveTitle('In')`, encoding: 'utf8' }
    expect(codes(round([part(0, 'e2e/login.spec.ts', 0)], [files[0]!, helper]).checks.get(0)!.known)).toContain("5 await expect(page).toHaveTitle('In')")
  })

  it("holds every test of a whole file's own checks, and none of its hooks'", () => {
    const whole = round([part(0, 'e2e/login.spec.ts')]).checks.get(0)!
    expect([...whole.own.keys()]).toEqual([2, 3, 4])
    expect([...whole.known.keys()]).toEqual([1, 2, 3, 4, 6, 7])
  })

  it('knows only the checks of the code that was sent', () => {
    const whole = round([part(0, 'e2e/login.spec.ts', 0)])
    const helper = whole.text!.slice(whole.text!.indexOf('\n### e2e/pages/login.ts'))
    const cut = round([part(0, 'e2e/login.spec.ts', 0)], files, 10_000 - (10_000 - (whole.text!.length - helper.length)))
    expect(cut.codeLeftOut).toEqual([0])
    expect([...cut.checks.get(0)!.known.keys()]).toEqual([1, 2])
  })

  it('counts the numbers in what it holds', () => {
    const all = [files[2]!]
    const size = '\n### e2e/other.spec.ts\n```\n'.length + files[2]!.content.length + '\n```'.length + '/* check 1 */ '.length
    expect(round([part(0, 'e2e/other.spec.ts', 0)], all, size).codeLeftOut).toEqual([])
    expect(round([part(0, 'e2e/other.spec.ts', 0)], all, size - 1).text).toBeNull()
  })

  it('gives the config before the code when it is handed one, and leaves it out of what it counts', () => {
    const config = { path: 'playwright.config.ts', content: "export default { use: { storageState: 'a.json' } }", encoding: 'utf8' }
    const configText = roundConfigText([...files, config])
    expect(configText).toBe("\n## The Playwright config\n\n### playwright.config.ts\n```\nexport default { use: { storageState: 'a.json' } }\n```\n")
    expect(roundConfigText(files)).toBe('')
    expect(roundConfigText([{ ...config, encoding: 'base64' }])).toBe('')
    const { text } = existingTestsRoundSource([...files, config], [part(0, 'e2e/other.spec.ts', 0)], { maxChars: 300, configText })
    expect(text!.indexOf('## The Playwright config')).toBeGreaterThan(text!.indexOf('Part 0:'))
    expect(text!.indexOf('## The Playwright config')).toBeLessThan(text!.indexOf('## The code'))
    expect(text!.match(/storageState/g)).toHaveLength(1)
    expect(round([part(0, 'e2e/other.spec.ts', 0)]).text).not.toContain('## The Playwright config')
  })
})

describe('a test that runs signed in and signed out', () => {
  const LOOP = [
    "import { test, expect } from '@playwright/test'",
    "for (const state of ['logged in', 'not logged in']) {",
    '  test(`opens (${state})`, async ({ page }) => { await expect(page).toHaveTitle(\'Open\') })',
    '}',
    "test('closes', async ({ page }) => { await expect(page).toHaveTitle('Closed') })",
    '',
  ].join('\n')
  const files = [
    { path: 'e2e/drawer.spec.ts', content: LOOP, encoding: 'utf8' },
    { path: 'e2e/other.spec.ts', content: "import { test, expect } from '@playwright/test'\ntest('other', async ({ page }) => { await expect(page).toHaveTitle('Other') })\n", encoding: 'utf8' },
  ]
  const part = (index: number, file: string, signedIn?: boolean) => ({ index, part: { title: 't', sourceTest: { file, ...(signedIn !== undefined ? { signedIn } : {}) } } })
  const parts = [part(0, 'e2e/drawer.spec.ts'), part(1, 'e2e/other.spec.ts')]
  const RULE = 'A part marked "may be two" holds tests that may run both signed in and signed out. When they do, a loop over login states included, give it two candidates: '
    + 'one with `signsIn` "yes" and one with "no", each with the checks of the tests that run that way, every check of a test in a loop in both, and a name that says which'

  it('asks for two of a part that may be split, says so only of it, and counts what it says', () => {
    const { text } = existingTestsRoundSource(files, parts, { maxChars: 10_000, mayBeTwo: new Set([0]) })
    expect(text).toContain('Part 0: the whole file e2e/drawer.spec.ts. (may be two)\n')
    expect(text).toContain('Part 1: the whole file e2e/other.spec.ts.\n')
    expect(text).toContain(RULE)
    // What comes before the code is what the frame counts.
    const frame = roundFrameLength(parts, '', files.length, new Set([0]))
    expect(text!.slice(0, frame - files.length - 1).endsWith('## The code')).toBe(true)
    expect(frame).toBeGreaterThan(roundFrameLength(parts, '', files.length))
    // None that may be: not a word of it.
    expect(existingTestsRoundSource(files, parts, { maxChars: 10_000 }).text).not.toMatch(/may be two|signed in/)
  })

  it('asks each half for the test as it runs in its state, and never asks to split one', () => {
    const halves = [part(0, 'e2e/drawer.spec.ts', true), part(1, 'e2e/drawer.spec.ts', false)]
    const { text } = existingTestsRoundSource(files, halves, { maxChars: 10_000, mayBeTwo: new Set([0, 1]) })
    expect(text).toContain('Part 0: the whole file e2e/drawer.spec.ts. Only as it runs signed in: give it one candidate, with `signsIn` "yes", and the checks of its tests that run signed in.')
    expect(text).toContain('Part 1: the whole file e2e/drawer.spec.ts. Only as it runs signed out: give it one candidate, with `signsIn` "no", and the checks of its tests that run signed out.')
    expect(text).not.toContain('may be two')
  })

  it("knows which of a test's own checks are in a test written inside a loop", () => {
    const { checks } = existingTestsRoundSource(files, parts, { maxChars: 10_000 })
    expect([...checks.get(0)!.own.keys()]).toEqual([1, 2])
    expect([...checks.get(0)!.looped!]).toEqual([1])
    expect(checks.get(1)!.looped).toBeUndefined()
  })
})
