/**
 * Reading a suite to propose tests from it, without running any of it:
 * every `test()` a file holds (nested in describes, in loops, under any
 * name the file gives its test function), and what a zip of the suite
 * holds: the test files the config finds, every file that holds tests of
 * Playwright's when the config can't all be read, the reasons a file can't
 * be read, and the files kept. The suite here is written for the pattern.
 */
import { describe, expect, it } from 'vitest'
import { NO_TESTS_IN_ZIP, SuiteReadRefused, readSuiteForProposals, testBlocksIn } from '../suiteReader.js'
import { parseCode } from '../importGraph.js'

const blocks = (code: string) => testBlocksIn(parseCode('a.spec.ts', code)).map(b => [b.index, b.title, b.inLoop])

describe("a file's tests", () => {
  it('finds each test at the top, inside describes, and with modifiers, in order', () => {
    expect(blocks(`
      import { test, expect } from '@playwright/test'
      test('opens the home page', async ({ page }) => {})
      test.describe('Search', () => {
        test.beforeEach(async () => {})
        test.describe.serial('filters', () => {
          test.skip('by date', async () => {})
          test('by agency', async () => { await test.step('pick', async () => {}) })
        })
      })`)).toEqual([[0, 'opens the home page', false], [1, 'by date', false], [2, 'by agency', false]])
  })

  it('counts a test written inside a loop once, marked as repeating, and reads a worked-out title as written', () => {
    expect(blocks(`
      import { test } from '@playwright/test'
      for (const role of ['admin', 'viewer']) {
        test(\`signs in as \${role}\`, async () => {})
      }
      ;['a', 'b'].forEach((x) => { test('checks ' + x, async () => {}) })`))
      .toEqual([[0, 'signs in as ${role}', true], [1, "'checks ' + x", true]])
  })

  it("never takes a helper's call for a test, but finds the tests inside its callback", () => {
    expect(blocks(`
      import { test } from '@playwright/test'
      import { register } from './registry'
      register('group', () => {
        test('a', async () => {})
        test('b', async () => {})
      })
      describe('not Playwright', () => {})`)).toEqual([[0, 'a', false], [1, 'b', false]])
  })

  it("never takes another tool's test function for Playwright's", () => {
    expect(blocks(`
      import { test, expect } from '@jest/globals'
      test('adds', () => { expect(1 + 1).toBe(2) })`)).toEqual([])
    expect(blocks(`
      test('a global Jest test', () => {})`)).toEqual([])
  })

  it("reads the team's own test function: a fixture file's test, one made with .extend, and one taken with require", () => {
    expect(blocks(`
      import { test } from './fixtures'
      test('from the fixture file', async () => {})`)).toEqual([[0, 'from the fixture file', false]])
    expect(blocks(`
      import { authTest } from '../support/fixtures'
      authTest.describe('Account', () => { authTest('shows the profile', async () => {}) })`)).toEqual([[0, 'shows the profile', false]])
    expect(blocks(`
      import { test as base } from '@playwright/test'
      const test = base.extend({})
      const signedIn = test.extend({})
      signedIn('opens the dashboard', async () => {})`)).toEqual([[0, 'opens the dashboard', false]])
    expect(blocks(`
      const { test } = require('@playwright/test')
      test('works under require', async () => {})`)).toEqual([[0, 'works under require', false]])
  })

  it("reads a test under the file's own name for its test function, and never a hook's body", () => {
    expect(blocks(`
      import { test as setup } from '@playwright/test'
      setup.beforeAll(async () => { setup('not a test', async () => {}) })
      setup('authenticate', async () => {})`)).toEqual([[0, 'authenticate', false]])
  })
})

const zipOf = (files: Record<string, string | Buffer>, top = 'suite') =>
  new Map(Object.entries(files).map(([p, c]) => [top ? `${top}/${p}` : p, Buffer.isBuffer(c) ? c : Buffer.from(c)]))

const CONFIG = `import { defineConfig } from '@playwright/test'
export default defineConfig({ testDir: './e2e', projects: [{ name: 'setup', testMatch: /.*\\.setup\\.ts/ }, { name: 'desktop', dependencies: ['setup'] }] })
`
const SUITE = {
  'playwright.config.ts': CONFIG,
  'package.json': '{"name":"suite"}',
  '.env': 'SECRET=1',
  'e2e/auth.setup.ts': "import { test as setup } from '@playwright/test'\nsetup('signs in once', async () => {})\n",
  'e2e/search.spec.ts': "import { test } from '@playwright/test'\nimport { openSearch } from './pages/search'\n// @scenario: Search by keyword\ntest('finds a grant', async () => { openSearch() })\ntest('shows no results', async () => {})\n",
  'e2e/pages/search.ts': 'export const openSearch = () => 1\n',
  'e2e/missing.spec.ts': "import { test } from '@playwright/test'\nimport { gone } from './pages/gone'\ntest('needs a gone helper', async () => { gone() })\n",
  'e2e/broken.spec.ts': "import { test } from '@playwright/test'\ntest('broken', async () => {\n",
  'e2e/helpers.spec.ts': 'export const notATest = 1\n',
  'features/search.feature': 'Feature: Search\n  Scenario: Search by keyword\n',
  'notes/unused.ts': 'export const x = 1\n',
}

describe('a suite from its zip', () => {
  it("finds every project's tests, lists unreadable files with their reason, skips a file with no test, and keeps only what the tests need", () => {
    const suite = readSuiteForProposals(zipOf(SUITE))
    expect(suite.topFolder).toBe('suite')
    expect(suite.config).toBe('playwright.config.ts')
    expect(suite.envFilesLeftOut).toEqual(['.env'])
    expect(suite.testFiles.map(f => [f.path, f.blocks.map(b => b.title), f.unreadable])).toEqual([
      ['e2e/auth.setup.ts', ['signs in once'], undefined],
      ['e2e/broken.spec.ts', [], "can't be read: line 3 isn't valid TypeScript."],
      ['e2e/missing.spec.ts', ['needs a gone helper'], "uses e2e/pages/gone, which isn't in the zip."],
      ['e2e/search.spec.ts', ['finds a grant', 'shows no results'], undefined],
    ])
    expect(suite.files.map(f => f.path)).toEqual([
      'e2e/auth.setup.ts', 'e2e/broken.spec.ts', 'e2e/missing.spec.ts', 'e2e/pages/search.ts', 'e2e/search.spec.ts',
      'features/search.feature', 'package.json', 'playwright.config.ts',
    ])
    expect(suite.importsUnsure).toBeUndefined()
  })

  it("finds the same tests when the config can't be read: by Playwright's usual names, and every other file that holds tests", () => {
    const suite = readSuiteForProposals(zipOf({
      ...SUITE,
      'playwright.config.ts': "import { defineConfig } from '@playwright/test'\nexport default defineConfig(makeConfig())\n",
    }))
    expect(suite.testFiles).toEqual(readSuiteForProposals(zipOf(SUITE)).testFiles)
  })

  it('finds them the same way when there is no config at all', () => {
    const { 'playwright.config.ts': _config, ...noConfig } = SUITE
    const suite = readSuiteForProposals(zipOf(noConfig))
    expect(suite.topFolder).toBe('suite')
    expect(suite.config).toBeNull()
    expect(suite.testFiles).toEqual(readSuiteForProposals(zipOf(SUITE)).testFiles)
  })

  // An app's repo with its Playwright suite in e2e/ beside the app's own
  // Jest unit tests, and a config whose projects are worked out by code.
  const MIXED = {
    'playwright.config.ts': "import { defineConfig } from '@playwright/test'\nimport { projectsFor } from './projects'\nexport default defineConfig({ testDir: './e2e', projects: projectsFor(process.env.BROWSERS) })\n",
    'projects.ts': 'export const projectsFor = (b?: string) => []\n',
    'e2e/fixtures.ts': "import { test as base } from '@playwright/test'\nexport const test = base.extend({})\n",
    'e2e/home.spec.ts': "import { test } from '@playwright/test'\ntest('opens the home page', async () => {})\n",
    'e2e/account.spec.ts': "import { test } from './fixtures'\ntest.describe('Account', () => { test('shows the profile', async () => {}) })\n",
    'e2e/unit/format.test.ts': "import { test, expect } from '@jest/globals'\ntest('formats', () => { expect(1).toBe(1) })\n",
    'src/format.test.ts': "import { test, expect } from '@jest/globals'\ntest('formats a date', () => { expect(1).toBe(1) })\n",
    'src/sum.test.ts': "test('adds', () => { expect(1 + 1).toBe(2) })\n",
  }

  it("uses the config's test folder when its projects can't be read, and counts only the files that use Playwright's test", () => {
    const suite = readSuiteForProposals(zipOf(MIXED))
    expect(suite.testFiles.map(f => [f.path, f.blocks.map(b => b.title)])).toEqual([
      ['e2e/account.spec.ts', ['shows the profile']],
      ['e2e/home.spec.ts', ['opens the home page']],
    ])
  })

  it('counts a spec whose tests a shared helper sets up as one, and keeps the helper for the read', () => {
    const suite = readSuiteForProposals(zipOf({
      ...MIXED,
      'e2e/utils/forms.ts': "import { test, expect } from '@playwright/test'\nexport function testFormSubmission(opts: { form: string }) {\n  test.describe(opts.form, () => { test('submits', async () => {}); test('prints', async () => {}) })\n}\n",
      'e2e/forms/apply.spec.ts': "import { testFormSubmission } from '../utils/forms'\ntestFormSubmission({ form: 'Apply' })\n",
      'e2e/forms/renew.spec.ts': "import { testFormSubmission } from '../utils/forms'\ntestFormSubmission({ form: 'Renew' })\n",
      'e2e/unit/date.test.ts': "import { formatDate } from './date'\ntest('formats', () => { formatDate() })\n",
      'e2e/unit/date.ts': 'export const formatDate = () => 1\n',
    }))
    expect(suite.testFiles.map(f => [f.path, f.blocks.length, f.unreadable])).toEqual([
      ['e2e/account.spec.ts', 1, undefined],
      ['e2e/forms/apply.spec.ts', 0, undefined],
      ['e2e/forms/renew.spec.ts', 0, undefined],
      ['e2e/home.spec.ts', 1, undefined],
    ])
    expect(suite.files.map(f => f.path)).toContain('e2e/utils/forms.ts')
  })

  it("lists a spec whose helper isn't in the zip, with the reason, since it can't be checked", () => {
    const suite = readSuiteForProposals(zipOf({
      ...MIXED,
      'e2e/forms/apply.spec.ts': "import { testFormSubmission } from '../utils/forms'\ntestFormSubmission({ form: 'Apply' })\n",
    }))
    expect(suite.testFiles.map(f => [f.path, f.blocks.length, f.unreadable])).toEqual([
      ['e2e/account.spec.ts', 1, undefined],
      ['e2e/forms/apply.spec.ts', 0, "uses e2e/utils/forms, which isn't in the zip."],
      ['e2e/home.spec.ts', 1, undefined],
    ])
  })

  it("leaves another tool's tests out even when the config's test folder can't be read", () => {
    const suite = readSuiteForProposals(zipOf({
      ...MIXED,
      'playwright.config.ts': "import { defineConfig } from '@playwright/test'\nimport { projectsFor, folder } from './projects'\nexport default defineConfig({ testDir: folder(), projects: projectsFor(process.env.BROWSERS) })\n",
    }))
    expect(suite.testFiles.map(f => f.path)).toEqual(['e2e/account.spec.ts', 'e2e/home.spec.ts'])
  })

  // The files beside the two MIXED finds by its test folder and the usual
  // names, when its projects can't be read.
  const alsoIn = (files: Record<string, string>, config = MIXED['playwright.config.ts']) =>
    readSuiteForProposals(zipOf({ ...MIXED, 'playwright.config.ts': config, ...files })).testFiles
      .filter(t => t.path !== 'e2e/account.spec.ts' && t.path !== 'e2e/home.spec.ts')
      .map(t => [t.path, t.blocks.map(b => b.title), t.unreadable])
  const DIRECT = "import { test } from '@playwright/test'\ntest('a', async () => {})\n"

  it.each([
    ['a setup file', 'e2e/auth.setup.ts', "import { test as setup } from '@playwright/test'\nsetup('signs in', async () => {})\n", 'signs in'],
    ['a name of the team\'s own', 'e2e/checkout.e2e.ts', "import { test } from './fixtures'\ntest.describe('Checkout', () => { test('pays', async () => {}) })\n", 'pays'],
    ['a folder of its own', 'api/orders.spec.ts', DIRECT, 'a'],
    ['a test function under another name', 'e2e/profile.ts', "import { signedIn } from './fixtures'\nsignedIn.describe('Profile', () => { signedIn('shows it', async () => {}) })\n", 'shows it'],
    ['one it makes itself', 'e2e/admin.ts', "import { test as base } from '@playwright/test'\nconst asAdmin = base.extend({})\nasAdmin('opens the console', async () => {})\n", 'opens the console'],
    ['a fixture two files away', 'e2e/a11y.ts', "import { test } from './kit'\ntest('reads out', async () => {})\n", 'reads out'],
    ['a loop', 'e2e/forms.ts', "import { test } from '@playwright/test'\n;['a', 'b'].forEach((f) => { test(`fills ${f}`, async () => {}) })\n", 'fills ${f}'],
    ['a function the file itself calls', 'e2e/roles.ts', "import { test } from '@playwright/test'\nfunction as(role: string) { test(`opens as ${role}`, async () => {}) }\n['admin'].forEach(as)\n", 'opens as ${role}'],
    ['a function a function the file calls calls', 'e2e/deep.ts', "import { test } from '@playwright/test'\nexport const one = () => { test('one', async () => {}) }\nconst all = () => one()\nall()\n", 'one'],
    ['require', 'e2e/legacy.js', "const { test } = require('@playwright/test')\ntest('works', async () => {})\n", 'works'],
    ["require of Playwright's other name", 'e2e/old.cjs', "const { test: check } = require('playwright/test')\ncheck('still works', async () => {})\n", 'still works'],
  ])("finds tests the config can't name, whatever their file: %s", (_what, path, code, title) => {
    const kit = { 'e2e/kit.ts': "export { test } from './fixtures'\n" }
    expect(alsoIn({ ...kit, [path]: code })).toEqual([[path, [title], undefined]])
  })

  it("lists one whose test function comes from a file that isn't in the zip", () => {
    expect(alsoIn({ 'e2e/auth.setup.ts': "import { test as setup } from './gone'\nsetup.describe('x', () => { setup('signs in', async () => {}) })\n" }))
      .toEqual([['e2e/auth.setup.ts', ['signs in'], "uses e2e/gone, which isn't in the zip."]])
    expect(alsoIn({ 'e2e/kit.ts': "import { test as base } from './gone'\nexport const test = base.extend({})\n", 'e2e/pay.e2e.ts': "import { test } from './kit'\ntest('pays', async () => {})\n" }))
      .toEqual([['e2e/pay.e2e.ts', ['pays'], "uses e2e/gone, which isn't in the zip."]])
  })

  it.each<[string, Record<string, string>]>([
    ['a helper that only makes tests for others', { 'e2e/make.ts': "import { test } from '@playwright/test'\nexport const make = (n: string) => test(n, async () => {})\nexport function more(n: string) { test.describe(n, () => { test('b', async () => {}) }) }\nexport default { all() { test('c', async () => {}) } }\n", 'e2e/uses.e2e.ts': "import { make } from './make'\nmake('d')\n" }],
    ['a helper that calls itself', { 'e2e/make.ts': "import { test } from '@playwright/test'\nexport function make(n: number) { test('n', async () => {}); if (n > 0) make(n - 1) }\n" }],
    ['fixtures and hooks alone', { 'e2e/spare.ts': "import { test as base } from '@playwright/test'\nexport const test = base.extend({})\ntest.beforeEach(async () => {})\n" }],
    ['Vitest', { 'src/x.unit.ts': "import { test, describe } from 'vitest'\ndescribe('x', () => { test('adds', () => {}) })\n", 'e2e/unit/y.test.ts': "import { it } from 'vitest'\nimport './gone'\nit('adds', () => {})\n" }],
    ['Vitest, through fixtures of the team\'s whose other imports the zip lacks', { 'src/util.ts': "import { test as base } from 'vitest'\nimport './generated'\nexport const test = base.extend({})\n", 'src/x.unit.ts': "import { test } from './util'\ntest('adds', () => {})\n" }],
    ['Jest', { 'src/x.unit.ts': "import { test } from '@jest/globals'\ntest('adds', () => {})\n", 'src/y.unit.ts': "test('adds', () => {})\n" }],
    ["Node's own runner", { 'src/x.unit.mjs': "import { test } from 'node:test'\ntest('adds', () => {})\n", 'e2e/unit/y.test.mjs': "import test from 'node:test'\nimport './gone.mjs'\ntest('adds', () => {})\n" }],
    ["Bun's runner", { 'e2e/unit/y.test.ts': "import { it } from 'bun:test'\nimport './gone'\nit('adds', () => {})\n" }],
    ['Mocha', { 'src/x.unit.js': "const { test } = require('mocha')\ntest('adds', () => {})\n", 'src/y.unit.js': "describe('x', () => { it('adds', () => {}) })\n" }],
    ['Cypress', { 'cypress/x.cy.ts': "describe('x', () => { it('opens', () => { cy.visit('/') }) })\n" }],
    ['component tests', { 'src/x.ct.tsx': "import { test } from '@playwright/experimental-ct-react'\ntest('shows', async () => {})\n" }],
    ['component tests, through fixtures of the team\'s', { 'src/ct.ts': "import { test as base } from '@playwright/experimental-ct-react'\nimport { Page } from '@playwright/test'\nexport const test = base.extend({})\nexport type P = Page\n", 'src/x.ct.tsx': "import { test } from './ct'\ntest('shows', async () => {})\n" }],
    ["the app's own function named test", { 'src/rules.ts': "export const test = (name: string, fn: () => void) => fn()\n", 'src/run.ts': "import { test } from './rules'\ntest('a rule', () => {})\n" }],
    ['built code', { 'dist/e2e/home.spec.js': DIRECT, '.output/account.spec.mjs': DIRECT, 'e2e/build/home.spec.js': DIRECT }],
    ["Playwright's own examples", { 'tests-examples/demo.spec.ts': DIRECT }],
    ['an installed package', { 'node_modules/kit/template.e2e.ts': DIRECT }],
  ])('never takes %s', (_what, files) => {
    expect(alsoIn(files)).toEqual([])
  })

  it('takes a folder named like built code when nothing else has its tests', () => {
    expect(alsoIn({
      'e2e/build/start.e2e.ts': DIRECT, 'e2e/build/stop.e2e.js': DIRECT, 'e2e/build/home.spec.ts': DIRECT, '.features-gen/home.spec.js': DIRECT,
      // The same name elsewhere: not beside the folder, not the same path in it, or not its source.
      'dist/unit/home.spec.js': DIRECT, 'api/build/home.spec.js': DIRECT, 'e2e/build/run.spec.js': DIRECT, 'e2e/deploy/run.spec.js': DIRECT,
    }).map(t => t[0])).toEqual([
      '.features-gen/home.spec.js', 'api/build/home.spec.js', 'dist/unit/home.spec.js', 'e2e/build/home.spec.ts',
      'e2e/build/run.spec.js', 'e2e/build/start.e2e.ts', 'e2e/build/stop.e2e.js', 'e2e/deploy/run.spec.js',
    ])
  })

  it('leaves the same copies and examples out when there is no config, and takes what the config names its tests in', () => {
    const { 'playwright.config.ts': _config, ...noConfig } = MIXED
    const copies = { 'dist/e2e/home.spec.js': DIRECT, 'tests-examples/demo.spec.ts': DIRECT }
    const found = (files: Record<string, string>) => readSuiteForProposals(zipOf(files)).testFiles.map(t => t.path)
    expect(found({ ...noConfig, ...copies })).toEqual(['e2e/account.spec.ts', 'e2e/home.spec.ts'])
    const at = (testDir: string) => ({ ...noConfig, ...copies, 'playwright.config.ts': `export default { testDir: '${testDir}', projects: projects() }\n` })
    expect(found(at('./dist/e2e'))).toContain('dist/e2e/home.spec.js')
    expect(found(at('tests-examples'))).toContain('tests-examples/demo.spec.ts')
  })

  it("takes each file's own tests when one test file uses another, and not the ones a file without its own already stands for", () => {
    const shared = { 'e2e/shared.ts': DIRECT }
    const reads = "import './shared'\n"
    expect(alsoIn({ ...shared, 'e2e/account.spec.ts': MIXED['e2e/account.spec.ts'] + reads }).map(t => t[0])).toEqual(['e2e/shared.ts'])
    expect(alsoIn({ ...shared, 'e2e/auth.setup.ts': DIRECT + reads }).map(t => [t[0], t[1]])).toEqual([['e2e/auth.setup.ts', ['a']], ['e2e/shared.ts', ['a']]])
    expect(alsoIn({ 'e2e/auth.setup.ts': DIRECT + reads, ...shared }).map(t => t[0])).toEqual(['e2e/auth.setup.ts', 'e2e/shared.ts'])
    expect(alsoIn({ ...shared, 'e2e/all.spec.ts': reads }).map(t => [t[0], t[1]])).toEqual([['e2e/all.spec.ts', []]])
    // One that can't be read is not proposed, so it stands for nothing.
    expect(alsoIn({ ...shared, 'e2e/all.spec.ts': reads + "import './gone'\n" }).map(t => t[0])).toEqual(['e2e/all.spec.ts', 'e2e/shared.ts'])
  })

  it("leaves out what the config's own testIgnore says, when that can be read", () => {
    const config = "import { projects } from './projects'\nexport default { testDir: './e2e', testIgnore: '**/old/**', projects: projects() }\n"
    expect(alsoIn({ 'e2e/old/a.e2e.ts': DIRECT, 'e2e/new/a.e2e.ts': DIRECT }, config)).toEqual([['e2e/new/a.e2e.ts', ['a'], undefined]])
  })

  it('looks no further when the config says which files it finds: its projects can all be read, or it has none and the rest can', () => {
    const more = { 'e2e/a.e2e.ts': DIRECT, 'api/b.spec.ts': DIRECT }
    const config = (rest: string) => `export default { testDir: './e2e'${rest} }\n`
    expect(alsoIn(more, config(", projects: [{ name: 'desktop' }]"))).toEqual([])
    expect(alsoIn(more, config(', retries: env.retries'))).toEqual([])
    expect(alsoIn(more, config(', testMatch: pattern()')).map(t => t[0])).toEqual(['api/b.spec.ts', 'e2e/a.e2e.ts'])
    expect(alsoIn(more, config(', ...shared')).map(t => t[0])).toEqual(['api/b.spec.ts', 'e2e/a.e2e.ts'])
  })

  it("keeps a test file whose tests a helper sets up, when it takes only a check from another tool", () => {
    expect(alsoIn({
      'e2e/make.ts': "import { test } from '@playwright/test'\nexport const make = (n: string) => test(n, async () => {})\n",
      'e2e/apply.spec.ts': "import { expect } from 'vitest'\nimport { make } from './make'\nmake('a')\nexpect(1)\n",
    })).toEqual([['e2e/apply.spec.ts', [], undefined]])
  })

  it('refuses a zip with no tests at all', () => {
    expect(() => readSuiteForProposals(zipOf({ 'README.md': 'hi', 'src/app.ts': 'export {}' })))
      .toThrow(new SuiteReadRefused(NO_TESTS_IN_ZIP))
  })
})

// Only the tests folder, whose helpers are imported by a path that starts
// with the folder itself, as a tsconfig one folder above it allows.
const TESTS_FOLDER = {
  'playwright.config.ts': "import { defineConfig } from '@playwright/test'\nimport env from './e2e/env'\nexport default defineConfig({ testDir: './e2e', projects: [{ name: 'desktop' }], retries: env.retries })\n",
  'e2e/env.ts': 'export default { retries: 1 }\n',
  'e2e/orders/cancel.spec.ts': "import { test, expect } from '@playwright/test'\nimport { openOrder } from 'tests/e2e/helpers/orders'\ntest('cancels an order', async ({ page }) => { await openOrder(page); await expect(page.getByText('Cancelled')).toBeVisible() })\n",
  'e2e/orders/refund.spec.ts': "import { refundTests } from 'tests/e2e/helpers/refunds'\nrefundTests('card')\n",
  'e2e/helpers/orders.ts': "import { signIn } from 'tests/e2e/helpers/session'\nexport async function openOrder(page: unknown) { await signIn(page) }\n",
  'e2e/helpers/session.ts': 'export async function signIn(page: unknown) { return page }\n',
  'e2e/helpers/refunds.ts': "import { test } from '@playwright/test'\nexport function refundTests(by: string) { test(`refunds by ${by}`, async () => {}) }\n",
  'e2e/helpers/unused.ts': 'export const x = 1\n',
}
const TSCONFIG = JSON.stringify({ compilerOptions: { baseUrl: '.' } })

describe('a zip of the tests folder alone', () => {
  it("follows imports that start with the folder's own name, keeps every helper they reach, and finds the tests a helper sets up", () => {
    const suite = readSuiteForProposals(zipOf(TESTS_FOLDER, 'tests'))
    expect(suite.topFolder).toBe('tests')
    expect(suite.testFiles.map(t => [t.path, t.blocks.map(b => b.title), t.unreadable])).toEqual([
      ['e2e/orders/cancel.spec.ts', ['cancels an order'], undefined],
      ['e2e/orders/refund.spec.ts', [], undefined],
    ])
    expect(suite.files.map(f => f.path)).toEqual([
      'e2e/env.ts', 'e2e/helpers/orders.ts', 'e2e/helpers/refunds.ts', 'e2e/helpers/session.ts',
      'e2e/orders/cancel.spec.ts', 'e2e/orders/refund.spec.ts', 'playwright.config.ts',
    ])
    expect(suite.importsUnsure).toBeUndefined()
  })

  it('finds the same tests and files as with its tsconfig', () => {
    const whole = readSuiteForProposals(zipOf({
      ...Object.fromEntries(Object.entries(TESTS_FOLDER).map(([p, c]) => [`tests/${p}`, c])),
      'tsconfig.json': TSCONFIG,
    }, 'web'))
    const alone = readSuiteForProposals(zipOf(TESTS_FOLDER, 'tests'))
    expect(whole.testFiles).toEqual(alone.testFiles.map(t => ({ ...t, path: `tests/${t.path}` })))
    expect(whole.files.map(f => f.path)).toEqual([...alone.files.map(f => `tests/${f.path}`), 'tsconfig.json'])
  })

  it("lists a test whose own code can't be found, with the import, and proposes the rest", () => {
    const suite = readSuiteForProposals(zipOf({
      ...TESTS_FOLDER,
      'e2e/orders/cancel.spec.ts': "import { test } from '@playwright/test'\nimport { gone } from 'tests/e2e/pages/gone'\ntest('cancels an order', async () => { gone() })\n",
      'e2e/orders/reopen.spec.ts': "import { test } from '@playwright/test'\nimport { gone } from '../pages/gone'\ntest('reopens an order', async () => { gone() })\n",
    }, 'tests'))
    expect(suite.testFiles.map(t => [t.path, t.blocks.length, t.unreadable, t.missingImport])).toEqual([
      ['e2e/orders/cancel.spec.ts', 1, "uses tests/e2e/pages/gone, which couldn't be found in the zip.", 'tests/e2e/pages/gone'],
      ['e2e/orders/refund.spec.ts', 0, undefined, undefined],
      ['e2e/orders/reopen.spec.ts', 1, "uses e2e/pages/gone, which isn't in the zip.", 'e2e/pages/gone'],
    ])
  })

  it('is unsure of an import it took for a package, unless a package.json lists it', () => {
    const withLodash = { ...TESTS_FOLDER, 'e2e/helpers/session.ts': "import fp from 'lodash/fp'\nexport async function signIn(page: unknown) { return fp(page) }\n" }
    const suite = readSuiteForProposals(zipOf(withLodash, 'tests'))
    expect(suite.importsUnsure).toBe(true)
    expect(suite.testFiles.some(t => t.unreadable)).toBe(false)
    expect(readSuiteForProposals(zipOf({ ...withLodash, 'package.json': '{"dependencies":{"lodash":"^4"}}' }, 'tests')).importsUnsure).toBeUndefined()
    // The config's own imports run no check.
    expect(readSuiteForProposals(zipOf({ ...TESTS_FOLDER, 'e2e/env.ts': "import 'dotenv/config'\nexport default { retries: 1 }\n" }, 'tests')).importsUnsure).toBeUndefined()
  })

  it("is unsure when a tsconfig that applies can't all be read, or the one the config names isn't in the zip or isn't plain text", () => {
    const unsure = (files: Record<string, string>) => readSuiteForProposals(zipOf({ ...TESTS_FOLDER, ...files }, 'tests')).importsUnsure
    const config = (tsconfig: string) => ({ 'playwright.config.ts': `import { defineConfig } from '@playwright/test'\nexport default defineConfig({ testDir: './e2e', tsconfig: ${tsconfig}, projects: [{ name: 'desktop' }] })\n` })
    expect(unsure({ 'tsconfig.json': '{' })).toBe(true)
    expect(unsure({ 'tsconfig.json': JSON.stringify({ extends: '../tsconfig.base.json' }) })).toBe(true)
    expect(unsure(config("'./tsconfig.e2e.json'"))).toBe(true)
    expect(unsure(config('pickConfig()'))).toBe(true)
    expect(unsure({ ...config("'./tsconfig.e2e.json'"), 'tsconfig.e2e.json': '{}' })).toBeUndefined()
  })

  it("uses the tsconfig the config names, and keeps it", () => {
    const suite = readSuiteForProposals(zipOf({
      ...TESTS_FOLDER,
      'playwright.config.ts': "import { defineConfig } from '@playwright/test'\nexport default defineConfig({ testDir: './e2e', tsconfig: './tsconfig.e2e.json', projects: [{ name: 'desktop' }] })\n",
      'tsconfig.e2e.json': JSON.stringify({ compilerOptions: { paths: { '@pages/*': ['./e2e/pages/*'] } } }),
      'e2e/pages/order.ts': 'export const order = 1\n',
      'e2e/orders/view.spec.ts': "import { test } from '@playwright/test'\nimport { order } from '@pages/order'\ntest('views an order', async () => { order })\n",
    }, 'tests'))
    expect(suite.testFiles.find(t => t.path === 'e2e/orders/view.spec.ts')!.unreadable).toBeUndefined()
    expect(suite.files.map(f => f.path)).toEqual(expect.arrayContaining(['e2e/pages/order.ts', 'tsconfig.e2e.json']))
  })

  it("lists a file whose test function comes from a package it can't read, and leaves another tool's out", () => {
    const suite = readSuiteForProposals(zipOf({
      ...TESTS_FOLDER,
      'e2e/kit.spec.ts': "import { test as base } from '@acme/test-kit'\nbase('uses the kit', async () => {})\n",
      'e2e/listed.spec.ts': "import { test } from '@acme/listed-kit'\ntest('uses a listed kit', async () => {})\n",
      'e2e/required.spec.ts': "const { test: base } = require('@acme/test-kit')\nbase('takes it with require', async () => {})\n",
      'e2e/vitest-required.spec.ts': "const { test } = require('vitest')\ntest('adds', () => {})\n",
      'e2e/own.spec.ts': "import { test } from 'playwright/test'\ntest('is Playwright\\'s', async () => {})\n",
      'e2e/jest.spec.ts': "import { test } from '@jest/globals'\ntest('adds', () => {})\n",
      'e2e/vitest.spec.ts': "import { test, describe } from 'vitest'\ndescribe.skip('x', () => { test('adds', () => {}) })\n",
      'e2e/global.spec.ts': "test('adds', () => {})\n",
      'package.json': '{"devDependencies":{"@acme/listed-kit":"1.0.0"}}',
    }, 'tests'))
    expect(suite.testFiles.map(t => [t.path, t.blocks.length, t.unreadable, t.missingImport])).toEqual([
      ['e2e/kit.spec.ts', 0, "gets its test function from @acme/test-kit, which OttoTester can't read.", undefined],
      ['e2e/listed.spec.ts', 0, "gets its test function from @acme/listed-kit, which OttoTester can't read.", undefined],
      ['e2e/orders/cancel.spec.ts', 1, undefined, undefined],
      ['e2e/orders/refund.spec.ts', 0, undefined, undefined],
      ['e2e/own.spec.ts', 1, undefined, undefined],
      ['e2e/required.spec.ts', 0, "gets its test function from @acme/test-kit, which OttoTester can't read.", undefined],
    ])
  })
})
