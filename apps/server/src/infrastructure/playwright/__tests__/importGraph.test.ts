/**
 * The import graph on its own, over files in memory: relative imports and
 * their extensions, a tsconfig alias through `extends`, `baseUrl`, a
 * cycle, a missing import, type-only imports, packages and built-ins, the
 * two orders it promises, and how a name that isn't found is told apart as
 * a package or the team's own code.
 */
import { describe, expect, it } from 'vitest'
import { bareImportsOf, importGraphOf } from '../importGraph.js'

const tsconfig = (o: unknown) => JSON.stringify(o)

describe('the import graph of a folder in memory', () => {
  it('follows relative imports, trying extensions, a .js written for a .ts file, and index files', () => {
    const g = importGraphOf([
      { path: 'e2e/a.spec.ts', content: "import { x } from './helpers/x'\nimport y from './helpers/y.js'\nimport z from '../shared'\n" },
      { path: 'e2e/helpers/x.ts', content: 'export const x = 1\n' },
      { path: 'e2e/helpers/y.ts', content: 'export default 2\n' },
      { path: 'shared/index.ts', content: "export default 3\nimport data from './data.json'\n" },
      { path: 'shared/data.json', content: '{}' },
    ])
    expect(g.reachedFrom('e2e/a.spec.ts')).toEqual(['e2e/helpers/x.ts', 'e2e/helpers/y.ts', 'shared/index.ts', 'shared/data.json'])
  })

  it('finds an alias through the tsconfig it extends, read from the folder of the one that sets paths', () => {
    const g = importGraphOf([
      { path: 'tsconfig.base.json', content: tsconfig({ compilerOptions: { paths: { '@support/*': ['support/*'] } } }) },
      // Comments and a trailing comma, as tsconfig files have.
      { path: 'tests/tsconfig.json', content: '{\n  // the base has the paths\n  "extends": "../tsconfig.base",\n}\n' },
      { path: 'tests/e2e/a.spec.ts', content: "import { f } from '@support/format'\n" },
      { path: 'support/format.ts', content: 'export const f = 1\n' },
    ])
    expect(g.resolve('tests/e2e/a.spec.ts', '@support/format')).toEqual({ kind: 'file', path: 'support/format.ts' })
    expect(g.tsconfigsFor(['tests/e2e/a.spec.ts'])).toEqual(['tests/tsconfig.json', 'tsconfig.base.json'])
  })

  it('reads paths from baseUrl when one is set, and baseUrl alone for a plain name', () => {
    const g = importGraphOf([
      { path: 'tsconfig.json', content: tsconfig({ compilerOptions: { baseUrl: './src', paths: { '~/*': ['lib/*'] } } }) },
      { path: 'a.spec.ts', content: "import '~/one'\nimport 'pages/login'\n" },
      { path: 'src/lib/one.ts', content: '' },
      { path: 'src/pages/login.ts', content: '' },
    ])
    expect(g.reachedFrom('a.spec.ts')).toEqual(['src/lib/one.ts', 'src/pages/login.ts'])
  })

  it('takes the exact paths key over a wildcard, and the longest prefix among wildcards', () => {
    const g = importGraphOf([
      { path: 'tsconfig.json', content: tsconfig({ compilerOptions: { paths: { '@app/*': ['wide/*'], '@app/pages/*': ['narrow/*'], '@app/config': ['exact.ts'] } } }) },
      { path: 'a.ts', content: '' },
      { path: 'wide/pages/login.ts', content: '' },
      { path: 'narrow/login.ts', content: '' },
      { path: 'exact.ts', content: '' },
    ])
    expect(g.resolve('a.ts', '@app/pages/login')).toEqual({ kind: 'file', path: 'narrow/login.ts' })
    expect(g.resolve('a.ts', '@app/config')).toEqual({ kind: 'file', path: 'exact.ts' })
  })

  it('walks a cycle once', () => {
    const g = importGraphOf([
      { path: 'a.ts', content: "import './b'\n" },
      { path: 'b.ts', content: "import './a'\nimport './c'\n" },
      { path: 'c.ts', content: '' },
    ])
    expect(g.reachedFrom('a.ts')).toEqual(['b.ts', 'c.ts'])
    expect(g.usersOf('a.ts')).toEqual(['b.ts'])
  })

  it('reports an import the folder lacks as missing, a matching alias with no file too, and never as a package', () => {
    const g = importGraphOf([
      { path: 'tsconfig.json', content: tsconfig({ compilerOptions: { paths: { '@team/*': ['helpers/*'] } } }) },
      { path: 'a.spec.ts', content: "import './gone'\nimport '@team/absent'\nimport '../outside'\n" },
    ])
    expect(g.importsOf('a.spec.ts').map(i => i.resolved)).toEqual([
      { kind: 'missing', specifier: './gone' },
      { kind: 'missing', specifier: '@team/absent' },
      { kind: 'missing', specifier: '../outside' },
    ])
    expect(g.bareImports()).toEqual([])
  })

  it('leaves out type-only imports, and keeps require, import() and export from', () => {
    const g = importGraphOf([
      { path: 'a.ts', content: [
        "import type { Page } from 'type-only-package'",
        "import { type Locator } from 'also-type-only'",
        "export { x } from './x'",
        "const fs = require('node:fs')",
        "const later = () => import('lazy-package')",
        "import * as path from 'path'",
        "import { test } from '@playwright/test'",
      ].join('\n') },
      { path: 'x.ts', content: 'export const x = 1\n' },
    ])
    expect(g.reachedFrom('a.ts')).toEqual(['x.ts'])
    expect(g.bareImports()).toEqual(['@playwright/test', 'lazy-package'])
  })

  it('returns reached files nearest first: by import depth, then in import order', () => {
    const g = importGraphOf([
      { path: 'spec.ts', content: "import './b'\nimport './a'\n" },
      { path: 'b.ts', content: "import './deep'\n" },
      { path: 'a.ts', content: "import './b'\nimport './other'\n" },
      { path: 'deep.ts', content: '' },
      { path: 'other.ts', content: '' },
    ])
    expect(g.reachedFrom('spec.ts')).toEqual(['b.ts', 'a.ts', 'deep.ts', 'other.ts'])
  })

  it('returns only the specs that use a helper through a chain of helpers, or every user with no specs given', () => {
    const files = [
      { path: 'spec.ts', content: "import './helperA'\n" },
      { path: 'helperA.ts', content: "import './helperB'\n" },
      { path: 'helperB.ts', content: '' },
      { path: 'other.spec.ts', content: '' },
    ]
    expect(importGraphOf(files, { specs: ['spec.ts', 'other.spec.ts'] }).usersOf('helperB.ts')).toEqual(['spec.ts'])
    expect(importGraphOf(files).usersOf('helperB.ts')).toEqual(['helperA.ts', 'spec.ts'])
  })

  it('reads the bare imports of a source, leaving out what its tsconfig resolves', () => {
    expect(bareImportsOf([
      { path: 'tsconfig.json', content: tsconfig({ compilerOptions: { paths: { '@helpers/*': ['helpers/*'] } } }) },
      { path: 'e2e/a.spec.ts', content: "import { test } from '@playwright/test'\nimport { h } from '@helpers/h'\nimport 'lodash/fp'\nimport 'node:fs'\n" },
      { path: 'helpers/h.ts', content: "import { authenticator } from 'otplib'\n" },
    ])).toEqual(['@playwright/test', 'lodash/fp', 'otplib'])
  })

  // The graph picks the files that run: a declaration file beside its
  // `.js` holds only types.
  it('takes the runtime file over a declaration file beside it, and a declaration file alone', () => {
    const g = importGraphOf([
      { path: 'spec.ts', content: "import { x } from './lib'\nimport { y } from './types-only'\n" },
      { path: 'lib.d.ts', content: 'export declare const x: number\n' },
      { path: 'lib.js', content: 'exports.x = 1\n' },
      { path: 'types-only.d.ts', content: 'export declare const y: number\n' },
    ])
    expect(g.reachedFrom('spec.ts')).toEqual(['lib.js', 'types-only.d.ts'])
    expect(g.importsOf('spec.ts').map(i => i.resolved.kind)).not.toContain('missing')
  })

  // The run executes what Playwright's resolver picks, so the graph must
  // pick the same file when two compete.
  it("picks the file Playwright's resolver picks when a .js and a .ts compete", () => {
    const g = importGraphOf([
      { path: 'spec.ts', content: ["import './helper'", "import './esm.js'", "import './dir'"].join('\n') },
      { path: 'helper.ts', content: '' },
      { path: 'helper.js', content: '' },
      { path: 'esm.ts', content: '' },
      { path: 'esm.jsx', content: '' },
      { path: 'dir/index.ts', content: '' },
      { path: 'dir/index.js', content: '' },
    ])
    expect(g.reachedFrom('spec.ts')).toEqual(['helper.js', 'esm.jsx', 'dir/index.js'])
  })

  it('leaves out an export list of types only, and keeps one with a value in it', () => {
    const g = importGraphOf([
      { path: 'a.ts', content: "export { type A, type B } from './types'\nexport { type C, d } from './mixed'\nexport * from './all'\n" },
      { path: 'types.ts', content: 'export type A = 1; export type B = 2\n' },
      { path: 'mixed.ts', content: 'export type C = 1; export const d = 2\n' },
      { path: 'all.ts', content: 'export const e = 3\n' },
    ])
    expect(g.reachedFrom('a.ts')).toEqual(['mixed.ts', 'all.ts'])
  })
})

describe('a name that isn\'t a relative path', () => {
  const f = (...paths: string[]) => paths.map(path => ({ path, content: '' }))
  const at = (from: string, specifier: string, files: Array<{ path: string; content: string }>, opts = {}) =>
    importGraphOf([{ path: from, content: '' }, ...files], opts).resolve(from, specifier)
  const file = (path: string) => ({ kind: 'file', path })
  const missing = (specifier: string) => ({ kind: 'missing', specifier })
  const listed = (specifier: string) => ({ kind: 'package', specifier, listed: true })
  const guessed = (specifier: string) => ({ kind: 'package', specifier, listed: false })
  const pkg = (o: unknown, path = 'package.json') => ({ path, content: JSON.stringify(o) })
  const ts = (compilerOptions: unknown, path = 'tsconfig.json', rest: object = {}) => ({ path, content: JSON.stringify({ compilerOptions, ...rest }) })

  it('is the one file its path names, from a folder above or from after the top folder the paths leave out', () => {
    expect(at('e2e/apply/a.spec.ts', 'tests/e2e/helpers/x', f('e2e/helpers/x.ts'), { topFolder: 'tests' })).toEqual(file('e2e/helpers/x.ts'))
    // The import may start further up than the zip does.
    expect(at('a.spec.ts', 'frontend/tests/helpers/x', f('helpers/x.ts'), { topFolder: 'tests' })).toEqual(file('helpers/x.ts'))
    expect(at('web/tests/a.spec.ts', 'tests/helpers', f('web/tests/helpers/index.ts'))).toEqual(file('web/tests/helpers/index.ts'))
    expect(at('e2e/specs/a.spec.ts', '@/pages/login', f('e2e/pages/login.ts'))).toEqual(file('e2e/pages/login.ts'))
    expect(at('e2e/specs/a.spec.ts', '~/config', f('e2e/config.ts'))).toEqual(file('e2e/config.ts'))
  })

  it('is missing when its path names more than one file, or none under a folder the team has', () => {
    expect(at('e2e/specs/a.spec.ts', 'utils/x', f('e2e/utils/x.ts', 'utils/x.ts'))).toEqual(missing('utils/x'))
    expect(at('e2e/specs/a.spec.ts', 'utils/gone', f('e2e/utils/x.ts'))).toEqual(missing('utils/gone'))
    expect(at('e2e/a.spec.ts', 'tests/gone', f('e2e/x.ts'), { topFolder: 'tests' })).toEqual(missing('tests/gone'))
  })

  it('is missing when no package can have its name, or its scope is a folder of the team\'s', () => {
    for (const specifier of ['@/pages/gone', '~/gone', '~helpers/gone', '$lib/gone', '_shared/gone', '@pages']) {
      expect(at('e2e/a.spec.ts', specifier, f('e2e/x.ts'))).toEqual(missing(specifier))
    }
    expect(at('e2e/specs/a.spec.ts', '@pages/login', f('e2e/pages/login.ts'))).toEqual(missing('@pages/login'))
  })

  it('is a guessed package when nothing says it is the team\'s, and another runtime\'s own name is built in', () => {
    for (const specifier of ['dotenv', 'lodash/fp', '@zip.js/zip.js', 'JSONStream']) {
      expect(at('e2e/a.spec.ts', specifier, f('e2e/x.ts'))).toEqual(guessed(specifier))
    }
    expect(at('e2e/a.spec.ts', 'bun:test', [])).toEqual({ kind: 'builtin' })
    expect(at('e2e/a.spec.ts', 'node:test', [])).toEqual({ kind: 'builtin' })
  })

  it('is a package a package.json at or above lists, or Playwright\'s own, even when a folder has its name', () => {
    const files = [...f('e2e/lodash/fp.ts', 'playwright/test.ts', 'e2e/acme/kit.ts'), pkg({ dependencies: { lodash: '^4' }, devDependencies: { '@acme/kit': '1.0.0' } })]
    expect(at('e2e/a.spec.ts', 'lodash/fp', files)).toEqual(listed('lodash/fp'))
    expect(at('e2e/a.spec.ts', '@acme/kit', files)).toEqual(listed('@acme/kit'))
    expect(at('e2e/a.spec.ts', 'playwright/test', files)).toEqual(listed('playwright/test'))
    expect(at('e2e/a.spec.ts', '@playwright/test', [])).toEqual(listed('@playwright/test'))
    // Named as the team's own, so its code isn't a registry's.
    expect(at('e2e/a.spec.ts', 'shared-kit', [pkg({ dependencies: { 'shared-kit': 'workspace:*' } })])).toEqual(guessed('shared-kit'))
    expect(at('e2e/a.spec.ts', 'lodash', [{ path: 'package.json', content: 'not json' }])).toEqual(guessed('lodash'))
  })

  it('follows what the tsconfig says first, even for a listed package', () => {
    const files = [...f('vendor/lodash/fp.ts'), ts({ paths: { 'lodash/*': ['vendor/lodash/*'] } }), pkg({ dependencies: { lodash: '^4' } })]
    expect(at('e2e/a.spec.ts', 'lodash/fp', files)).toEqual(file('vendor/lodash/fp.ts'))
  })

  it('never guesses a file for a name a paths key claims', () => {
    const files = [...f('app/helper.ts'), ts({ paths: { 'app/*': ['src/*'] } })]
    expect(at('e2e/a.spec.ts', 'app/helper', files)).toEqual(missing('app/helper'))
  })

  it('takes the longest paths key that finds a file, then baseUrl', () => {
    const files = [...f('wide/login.ts', 'shared/x.ts'), ts({ baseUrl: '.', paths: { '@app/*': ['wide/*'], '@app/login*': ['gone/*'], 'shared/*': ['gone/*'] } })]
    expect(at('e2e/a.spec.ts', '@app/login', files)).toEqual(file('wide/login.ts'))
    expect(at('e2e/a.spec.ts', 'shared/x', files)).toEqual(file('shared/x.ts'))
  })

  it('lets a lone * claim nothing', () => {
    const files = [ts({ paths: { '*': ['./types/*'] } }), pkg({ dependencies: { lodash: '^4' } })]
    expect(at('e2e/a.spec.ts', 'lodash', files)).toEqual(listed('lodash'))
    expect(at('e2e/a.spec.ts', 'dotenv', files)).toEqual(guessed('dotenv'))
    expect(at('e2e/a.spec.ts', 'tests/gone', [ts({ paths: { '*': ['./node_modules/*'] } })], { topFolder: 'tests' })).toEqual(missing('tests/gone'))
  })

  it('reads a paths key that leads only to declaration files, or to node_modules, as a package\'s', () => {
    for (const files of [f('types/kit.d.ts'), []]) {
      const typed = [...files, ts({ paths: { 'acme-kit': ['./types/kit.d.ts'] } })]
      expect(at('e2e/a.spec.ts', 'acme-kit', typed)).toEqual(guessed('acme-kit'))
      expect(at('e2e/a.spec.ts', 'acme-kit', [...typed, pkg({ devDependencies: { 'acme-kit': '2' } })])).toEqual(listed('acme-kit'))
    }
    // Written without its extension, and found as a declaration file.
    expect(at('e2e/a.spec.ts', 'acme-kit', [...f('types/acme-kit.d.ts'), ts({ paths: { '*': ['types/*'], 'acme-*': ['types/acme-*'] } })])).toEqual(guessed('acme-kit'))
    expect(at('e2e/a.spec.ts', 'react', [ts({ paths: { react: ['./node_modules/@types/react'] } })])).toEqual(listed('react'))
    // An override of a listed package whose file isn't here.
    expect(at('e2e/a.spec.ts', 'acme-kit', [ts({ paths: { 'acme-kit': ['./patched/kit.ts'] } }), pkg({ dependencies: { 'acme-kit': '2' } })])).toEqual(listed('acme-kit'))
    expect(at('e2e/a.spec.ts', 'acme-kit', [ts({ paths: { 'acme-kit': ['./patched/kit.ts'] } })])).toEqual(missing('acme-kit'))
    // baseUrl finding only a declaration file is no different.
    expect(at('e2e/a.spec.ts', 'shim', [...f('shim.d.ts'), ts({ baseUrl: '.' })])).toEqual(guessed('shim'))
  })

  it('follows a # name through the nearest package.json, as Node does', () => {
    const files = [
      ...f('e2e/helpers/x.ts', 'src/y.ts'),
      pkg({ imports: { '#helpers/*': './e2e/helpers/*.ts', '#y': { browser: './gone.ts', default: './src/y.ts' }, '#dep': 'lodash' } }),
    ]
    expect(at('e2e/a.spec.ts', '#helpers/x', files)).toEqual(file('e2e/helpers/x.ts'))
    expect(at('e2e/a.spec.ts', '#y', files)).toEqual(file('src/y.ts'))
    expect(at('e2e/a.spec.ts', '#dep', files)).toEqual(listed('lodash'))
    expect(at('e2e/a.spec.ts', '#helpers/gone', files)).toEqual(missing('#helpers/gone'))
    expect(at('e2e/a.spec.ts', '#helpers/x', f('e2e/helpers/x.ts'))).toEqual(missing('#helpers/x'))
  })

  it('takes the condition of a # name that applies, and never swaps in another when its file is gone', () => {
    const both = (type?: string, ...paths: string[]) => [
      ...f(...paths),
      pkg({ ...(type ? { type } : {}), imports: { '#h': { browser: './browser.ts', import: './esm.ts', require: './cjs.ts', default: './any.ts' } } }),
    ]
    const all = ['browser.ts', 'esm.ts', 'cjs.ts', 'any.ts']
    expect(at('e2e/a.spec.ts', '#h', both(undefined, ...all))).toEqual(file('cjs.ts'))
    expect(at('e2e/a.spec.ts', '#h', both('module', ...all))).toEqual(file('esm.ts'))
    expect(at('e2e/a.spec.mts', '#h', both(undefined, ...all))).toEqual(file('esm.ts'))
    expect(at('e2e/a.spec.cts', '#h', both('module', ...all))).toEqual(file('cjs.ts'))
    expect(at('e2e/a.spec.ts', '#h', both(undefined, 'browser.ts', 'esm.ts', 'any.ts'))).toEqual(missing('#h'))
    // One that lists nothing that applies, or is turned off.
    expect(at('e2e/a.spec.ts', '#h', [...f('browser.ts'), pkg({ imports: { '#h': { browser: './browser.ts' } } })])).toEqual(missing('#h'))
    expect(at('e2e/a.spec.ts', '#h', [...f('any.ts'), pkg({ imports: { '#h': { node: null, default: './any.ts' } } })])).toEqual(missing('#h'))
    expect(at('e2e/a.spec.ts', '#h', [...f('in.ts'), pkg({ imports: { '#h': { node: { browser: './gone.ts', default: './in.ts' } } } })])).toEqual(file('in.ts'))
    expect(at('e2e/a.spec.ts', '#h', [pkg({ imports: { '#h': 'node:fs' } })])).toEqual({ kind: 'builtin' })
  })

  it('reads a jsconfig where there is no tsconfig, and the one tsconfig it is told to', () => {
    expect(at('e2e/a.spec.js', '@app/x', [...f('lib/x.js'), ts({ paths: { '@app/*': ['lib/*'] } }, 'jsconfig.json')])).toEqual(file('lib/x.js'))
    const files = [...f('lib/x.ts', 'other/x.ts'), ts({ paths: { '@app/*': ['lib/*'] } }, 'tsconfig.json'), ts({ paths: { '@app/*': ['other/*'] } }, 'tsconfig.e2e.json')]
    expect(at('e2e/a.spec.ts', '@app/x', files, { tsconfig: 'tsconfig.e2e.json' })).toEqual(file('other/x.ts'))
  })

  it('says when a tsconfig that applies couldn\'t all be read', () => {
    const problem = (files: Array<{ path: string; content: string }>, opts = {}) => importGraphOf([...f('e2e/a.spec.ts'), ...files], opts).tsconfigProblemFor(['e2e/a.spec.ts'])
    expect(problem([ts({}, 'tsconfig.json')])).toBe(false)
    expect(problem([])).toBe(false)
    expect(problem([{ path: 'tsconfig.json', content: '{ "compilerOptions": {' }])).toBe(true)
    expect(problem([ts({}, 'e2e/tsconfig.json', { extends: '../../tsconfig.base.json' })])).toBe(true)
    expect(problem([ts({}, 'e2e/tsconfig.json', { extends: '../base' }), ts({}, 'base.json', { extends: './gone' })])).toBe(true)
    expect(problem([ts({}, 'tsconfig.json', { extends: '@tsconfig/node20/tsconfig.json' })])).toBe(false)
    expect(problem([ts({}, 'tsconfig.json')], { tsconfig: 'tsconfig.gone.json' })).toBe(true)
    // One that applies to no test says nothing about them.
    expect(problem([{ path: 'app/tsconfig.json', content: '{' }])).toBe(false)
  })
})
