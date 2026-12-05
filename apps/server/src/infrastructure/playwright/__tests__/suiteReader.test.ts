/**
 * Reading a team's Playwright suite without running it: the config forms
 * it takes, the fields it refuses by name, the files each project finds,
 * and what a test reaches and does.
 */
import { describe, expect, it } from 'vitest'
import { SuiteConfigRefused, findConfigs, openSuite, readSuiteConfig, setupChainOf, suiteFolder, type SuiteConfig } from '../suiteReader.js'

const folder = (files: Record<string, string | null>) => suiteFolder(Object.entries(files).map(([path, content]) => ({ path, content })))
const configOf = (text: string, extra: Record<string, string> = {}) => readSuiteConfig(folder({ 'playwright.config.ts': text, ...extra }), 'playwright.config.ts')
const refusal = (text: string): string => {
  try {
    configOf(text)
  } catch (err) {
    if (err instanceof SuiteConfigRefused) return err.message
    throw err
  }
  throw new Error('not refused')
}

describe('reading a Playwright config without running it', () => {
  it.each([
    ['export default defineConfig({...})', "import { defineConfig } from '@playwright/test'\nexport default defineConfig({ projects: [{ name: 'chromium' }] })"],
    ['export default {...}', "export default { projects: [{ name: 'chromium' }] } satisfies PlaywrightTestConfig"],
    ['module.exports = {...}', "module.exports = { projects: [{ name: 'chromium' }] }"],
    ['a const exported by name', "const config = defineConfig({ projects: [{ name: 'chromium' }] })\nexport default config"],
  ])('takes %s', (_form, text) => {
    expect(configOf(text).projects).toEqual([{ name: 'chromium', dependencies: [] }])
  })

  it('reads the fields that pick files as plain values, and lets any other setting be computed', () => {
    const config = configOf(`
      import { defineConfig, devices } from '@playwright/test'
      export default defineConfig({
        testDir: './e2e',
        testIgnore: ['**/skip/**', /draft/i],
        timeout: Number(process.env.TIMEOUT) || 30000,
        reporter: process.env.CI ? 'dot' : 'list',
        globalSetup: require.resolve('./global-setup'),
        use: { baseURL: process.env.BASE_URL, ...devices['Desktop Chrome'] },
        projects: [
          { name: 'setup', testMatch: /.*\\.setup\\.ts/ },
          { name: \`Chrome\`, dependencies: ['setup'], use: { ...devices['Desktop Chrome'] } },
        ],
      })`)
    expect(config).toEqual({
      path: 'playwright.config.ts',
      testDir: './e2e',
      testIgnore: [{ glob: '**/skip/**' }, { regex: { source: 'draft', flags: 'i' } }],
      projects: [
        { name: 'setup', testMatch: [{ regex: { source: '.*\\.setup\\.ts', flags: '' } }], dependencies: [] },
        { name: 'Chrome', dependencies: ['setup'] },
      ],
      unusedSettings: ['globalSetup', 'reporter'],
    })
  })

  it.each([
    ['a computed test folder', "import path from 'path'\nexport default { testDir: path.join(__dirname, 'e2e'), projects: [{ name: 'a' }] }", 'Its config sets testDir'],
    ['a variable as a project name', "const n = 'a'\nexport default { projects: [{ name: n }] }", 'Project 1 in its config sets name'],
    ['a condition in a project pattern', "export default { projects: [{ name: 'a', testMatch: process.env.CI ? '*.ci.ts' : '*.ts' }] }", 'The project "a" in its config sets testMatch'],
    ['a shorthand field', "const testDir = './e2e'\nexport default { testDir, projects: [{ name: 'a' }] }", 'Its config sets testDir'],
    ['a spread into a project', "const base = {}\nexport default { projects: [{ ...base, name: 'a' }] }", 'copies in other settings'],
    ['a list of projects worked out when it runs', "const projects = []\nexport default { projects }", 'Its config sets projects'],
    ['computed dependencies', "const deps = ['setup']\nexport default { projects: [{ name: 'a', dependencies: deps }] }", 'The project "a" in its config sets dependencies'],
    ['a config with no projects', "export default { testDir: './e2e' }", 'Its config has no projects'],
    ['a config exported another way', "export default makeConfig()", "OttoTester can't read its config without running it"],
    ['a test folder outside the suite\'s folder', "export default { testDir: '../shared-tests', projects: [{ name: 'a' }] }", 'Its config sets testDir to "../shared-tests", which is outside the folder that holds package.json'],
    ['a project\'s test folder outside the suite\'s folder', "export default { projects: [{ name: 'a', testDir: '../../elsewhere' }] }", 'The project "a" in its config sets testDir to "../../elsewhere", which is outside'],
  ])('refuses %s, naming the field', (_what, text, words) => {
    expect(refusal(text)).toContain(words)
  })

  it('reads a test folder from a config in a subfolder relative to that folder', () => {
    const files = { 'tests/playwright.config.ts': "export default { testDir: '../e2e', projects: [{ name: 'a' }] }", 'e2e/a.spec.ts': '' }
    const config = readSuiteConfig(folder(files), 'tests/playwright.config.ts')
    expect(openSuite(folder(files)).projectTestFiles(config, 'a')).toEqual(['e2e/a.spec.ts'])
  })

  it('finds configs nearest the root first, never in node_modules', () => {
    expect(findConfigs(['tests/playwright.config.ts', 'playwright.config.js', 'node_modules/x/playwright.config.ts', 'a/b/playwright.config.mts']))
      .toEqual(['playwright.config.js', 'tests/playwright.config.ts', 'a/b/playwright.config.mts'])
  })

  it('names the projects a project runs first, and those they run first', () => {
    const config = { projects: [
      { name: 'db', dependencies: [] }, { name: 'auth', dependencies: ['db'] }, { name: 'Chrome', dependencies: ['auth'] },
    ] } as unknown as SuiteConfig
    expect(setupChainOf(config, 'Chrome')).toEqual(['auth', 'db'])
  })
})

describe('the test files a project finds', () => {
  const files = {
    'playwright.config.ts': '',
    'e2e/a.spec.ts': '', 'e2e/deep/b.test.tsx': '', 'e2e/c.ts': '', 'e2e/skip/d.spec.ts': '',
    'e2e/.features-gen/e.spec.js': '', 'e2e/node_modules/f.spec.ts': '', 'e2e/README.md': '', 'other/g.spec.ts': '',
    'e2e/auth.setup.ts': '',
  }
  const reader = openSuite(folder(files))
  const config = (projects: SuiteConfig['projects'], top: Partial<SuiteConfig> = {}): SuiteConfig =>
    ({ path: 'playwright.config.ts', projects, unusedSettings: [], ...top })

  it("matches Playwright's default pattern under the test folder, names starting with a dot included, never node_modules", () => {
    expect(reader.projectTestFiles(config([{ name: 'a', dependencies: [] }], { testDir: './e2e' }), 'a'))
      .toEqual(['e2e/.features-gen/e.spec.js', 'e2e/a.spec.ts', 'e2e/deep/b.test.tsx', 'e2e/skip/d.spec.ts'])
  })

  it("uses a project's own pattern and ignore over the top level's", () => {
    const c = config([
      { name: 'setup', testMatch: [{ regex: { source: '.*\\.setup\\.ts', flags: '' } }], dependencies: [] },
      { name: 'a', testIgnore: [{ glob: 'skip/**' }], dependencies: [] },
    ], { testDir: 'e2e', testIgnore: [{ glob: '**/deep/**' }] })
    expect(reader.projectTestFiles(c, 'setup')).toEqual(['e2e/auth.setup.ts'])
    expect(reader.projectTestFiles(c, 'a')).toEqual(['e2e/.features-gen/e.spec.js', 'e2e/a.spec.ts', 'e2e/deep/b.test.tsx'])
  })

  it('matches a glob without regard to case', () => {
    const c = config([{ name: 'a', testDir: 'e2e', testMatch: [{ glob: 'A.SPEC.TS' }], dependencies: [] }])
    expect(reader.projectTestFiles(c, 'a')).toEqual(['e2e/a.spec.ts'])
  })
})

describe('what a test reaches and does', () => {
  it('reads the settings it and its helpers read, in every form', () => {
    const reader = openSuite(folder({
      'a.spec.ts': "import { h } from './h'\nconst url = process.env.BASE_URL\nconst user = process.env['TEST_USER']\n",
      'h.ts': 'export const { API_KEY, TIMEOUT: timeout } = process.env\n',
    }))
    expect(reader.readTest('a.spec.ts').envReads).toEqual(['API_KEY', 'BASE_URL', 'TEST_USER', 'TIMEOUT'])
  })

  it('notices a screenshot or snapshot comparison in a helper it uses', () => {
    const reader = openSuite(folder({
      'a.spec.ts': "import { look } from './look'\n",
      'look.ts': 'export async function look(page) { await expect(page).toHaveScreenshot() }\n',
      'b.spec.ts': "test('x', () => expect('a').toBe('a'))\n",
    }))
    expect(reader.readTest('a.spec.ts').usesScreenshots).toBe(true)
    expect(reader.readTest('b.spec.ts').usesScreenshots).toBe(false)
  })

  it('flags a read from the working folder: process.cwd(), or an fs read of a relative path, in the test or a helper', () => {
    const reader = openSuite(folder({
      'cwd.spec.ts': "const here = process.cwd()\n",
      'fs.spec.ts': "import * as fs from 'node:fs'\nfs.readFileSync('data/users.json', 'utf8')\n",
      'named.spec.ts': "import { readFileSync } from 'fs'\nreadFileSync(`fixtures/a.csv`)\n",
      'promises.spec.ts': "const fs = require('fs')\nawait fs.promises.readFile('./x.txt')\n",
      'helper.spec.ts': "import './load'\n",
      'load.ts': "import { readFile } from 'fs/promises'\nexport const data = readFile('seed.json')\n",
      'safe.spec.ts': "import * as fs from 'fs'\nimport * as path from 'path'\nfs.readFileSync(path.join(__dirname, 'x.json'))\nfs.readFileSync('/etc/hosts')\nfs.writeFileSync('out.txt', 'x')\n",
    }))
    for (const p of ['cwd.spec.ts', 'fs.spec.ts', 'named.spec.ts', 'promises.spec.ts']) expect(reader.readTest(p).readsWorkingFolder).toEqual([p])
    expect(reader.readTest('helper.spec.ts').readsWorkingFolder).toEqual(['load.ts'])
    expect(reader.readTest('safe.spec.ts').readsWorkingFolder).toEqual([])
  })

  it('reads @scenario names from its comments, wherever they sit', () => {
    const reader = openSuite(folder({
      'a.spec.ts': [
        '/**',
        ' * @scenario Sign in with a valid user',
        ' */',
        "test('one', async () => {",
        '  // @scenario: Sign out',
        '})',
        "test('two', async () => {})  /* @scenario Reset a password */",
        "const s = '@scenario not a comment'",
      ].join('\n'),
    }))
    expect(reader.readTest('a.spec.ts').scenarios).toEqual(['Sign in with a valid user', 'Sign out', 'Reset a password'])
  })

  it('tells a spec playwright-bdd wrote', () => {
    const reader = openSuite(folder({
      '.features-gen/a.spec.js': "import { test } from 'playwright-bdd'\n",
      'b.spec.ts': '// Generated from: features/b.feature\nimport { test } from "./fixtures"\n',
      'fixtures.ts': '',
      'c.spec.ts': "import { test } from '@playwright/test'\n",
    }))
    expect(reader.readTest('.features-gen/a.spec.js').generatedFromFeature).toBe(true)
    expect(reader.readTest('b.spec.ts').generatedFromFeature).toBe(true)
    expect(reader.readTest('c.spec.ts').generatedFromFeature).toBe(false)
  })

  it('names a file that is not text, or has a mistake, by its line', () => {
    const reader = openSuite(folder({
      'a.spec.ts': "import './broken'\nimport './binary'\n",
      'broken.ts': 'export const x = 1\nexport const y = = 2\n',
      'binary.ts': null,
    }))
    expect(reader.readTest('a.spec.ts').unreadable).toEqual([
      { path: 'broken.ts', why: 'mistake', line: 2 },
      { path: 'binary.ts', why: 'notText' },
    ])
  })
})
