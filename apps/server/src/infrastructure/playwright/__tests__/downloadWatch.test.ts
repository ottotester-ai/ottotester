/**
 * Adding the download watcher to every spec of a run. The watcher itself
 * is tested in `downloadHelper.test.ts`, and the two together in a real
 * Playwright run in `downloadHelper.realRun.test.ts`.
 */
import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { applyDownloadWatch, DOWNLOAD_WATCH_MARKER, injectDownloadWatch, removeDownloadWatch } from '../downloadWatch.js'
import { ensureProvenanceHeader, extractTestCaseIdFromHeader } from '@server/domain/testScripts/provenanceHeader.js'

const SPEC = `import { test, expect } from '@playwright/test'\n\ntest('a', async ({ page }) => {\n  await page.goto('/')\n})\n`

describe('injectDownloadWatch', () => {
  it('starts watching on the first line and checks on the last, for a spec directly in tests/', () => {
    const out = injectDownloadWatch(SPEC, 'search.spec.ts')
    const lines = out.split('\n')
    expect(lines[0]).toBe(`import { watchDownloads, checkDownloads } from './downloads'; watchDownloads(); import { test, expect } from '@playwright/test'`)
    expect(out.trimEnd().endsWith('checkDownloads()')).toBe(true)
    expect(out).toContain(DOWNLOAD_WATCH_MARKER)
  })

  it('keeps every line of the spec on its own line number, so a failure points where the stored script does', () => {
    const original = SPEC.split('\n')
    const out = injectDownloadWatch(SPEC, 'search.spec.ts').split('\n')
    for (let i = 1; i < original.length - 1; i++) expect(out[i]).toBe(original[i])
    expect(out[0].endsWith(original[0])).toBe(true)
  })

  it('climbs to tests/ from a nested spec and a sign-in setup step, with either separator', () => {
    expect(injectDownloadWatch(SPEC, '_fixtures/login-as-admin.spec.ts')).toContain(`from '../downloads'`)
    expect(injectDownloadWatch(SPEC, 'people\\create\\add.spec.ts')).toContain(`from '../../downloads'`)
  })

  it('adds it once however often a spec is swept', () => {
    const once = injectDownloadWatch(SPEC, 'a.spec.ts')
    expect(injectDownloadWatch(once, 'a.spec.ts')).toBe(once)
  })

  it('puts the check on a new line when the spec has no final line break', () => {
    const out = injectDownloadWatch(SPEC.trimEnd(), 'a.spec.ts')
    expect(out).toContain('})\n// ' + DOWNLOAD_WATCH_MARKER)
  })

  it('leaves the provenance header on the first line, so the run still knows which test a spec is', () => {
    const stored = ensureProvenanceHeader(SPEC, 'tc-9')
    const out = injectDownloadWatch(stored, 'a.spec.ts')
    expect(out.split('\n')[0]).toBe(stored.split('\n')[0])
    expect(extractTestCaseIdFromHeader(out)).toBe('tc-9')
    // The watcher sits on the first statement's own line.
    const firstCode = stored.split('\n').findIndex(l => l.startsWith('import '))
    expect(out.split('\n')[firstCode]).toBe(`import { watchDownloads, checkDownloads } from './downloads'; watchDownloads(); ${stored.split('\n')[firstCode]}`)
  })

  it('keeps leading comments and blank lines, block comments included, ahead of the watcher', () => {
    const spec = `// OttoTester stand-in: this prerequisite test has no saved script.\n/* about\n   this test */\n\n  import { test } from '@playwright/test'\n`
    const out = injectDownloadWatch(spec, 'a.spec.ts')
    expect(out.startsWith('// OttoTester stand-in: this prerequisite test has no saved script.\n/* about\n   this test */\n\n  import { watchDownloads')).toBe(true)
  })
})

describe('removeDownloadWatch', () => {
  const specs: Record<string, string> = {
    plain: SPEC,
    'with a header': ensureProvenanceHeader(SPEC, 'tc-9'),
    'no final line break': SPEC.trimEnd(),
    'Windows line endings': SPEC.replace(/\n/g, '\r\n'),
    'only comments': '// nothing to run\n',
    empty: '',
  }

  it.each(Object.entries(specs))('gives back exactly the stored spec: %s', (_label, spec) => {
    for (const rel of ['a.spec.ts', '_fixtures/sign-in.spec.ts', 'people/create/add.spec.ts']) {
      expect(removeDownloadWatch(injectDownloadWatch(spec, rel))).toBe(spec)
    }
  })

  it('leaves a spec without the watcher alone', () => {
    for (const spec of Object.values(specs)) expect(removeDownloadWatch(spec)).toBe(spec)
  })
})

describe('applyDownloadWatch', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  function runDirWith(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'download-watch-'))
    dirs.push(dir)
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
      fs.writeFileSync(path.join(dir, rel), body)
    }
    return dir
  }

  it('adds the watcher to every spec in the run folder, nested ones included, and nothing else', () => {
    const dir = runDirWith({
      'tests/downloads.ts': '// helper',
      'tests/seed.spec.ts': SPEC,
      'tests/_fixtures/login-as-admin.spec.ts': SPEC,
      'tests/forms/submit.spec.ts': SPEC,
      'tests/numbers.ts': '// not a spec',
    })
    applyDownloadWatch(dir)
    const read = (rel: string) => fs.readFileSync(path.join(dir, rel), 'utf-8')
    expect(read('tests/seed.spec.ts')).toContain(`from './downloads'`)
    expect(read('tests/_fixtures/login-as-admin.spec.ts')).toContain(`from '../downloads'`)
    expect(read('tests/forms/submit.spec.ts')).toContain(`from '../downloads'`)
    expect(read('tests/numbers.ts')).toBe('// not a spec')
    expect(read('tests/downloads.ts')).toBe('// helper')
    // A second sweep, as a heal check pass does, changes nothing.
    const before = read('tests/forms/submit.spec.ts')
    applyDownloadWatch(dir)
    expect(read('tests/forms/submit.spec.ts')).toBe(before)
  })

  it('refuses, saying why, a run folder with specs but no helper file', () => {
    const dir = runDirWith({ 'tests/a.spec.ts': SPEC })
    expect(() => applyDownloadWatch(dir)).toThrow("The run folder has no tests/downloads.ts, which checks downloaded files for viruses, so its tests can't run.")
    expect(fs.readFileSync(path.join(dir, 'tests/a.spec.ts'), 'utf-8')).toBe(SPEC)
  })

  it('does nothing for a folder with no specs', () => {
    expect(() => applyDownloadWatch(runDirWith({ 'playwright.config.ts': '' }))).not.toThrow()
    expect(() => applyDownloadWatch(path.join(os.tmpdir(), 'no-such-run-folder-' + Date.now()))).not.toThrow()
  })
})
