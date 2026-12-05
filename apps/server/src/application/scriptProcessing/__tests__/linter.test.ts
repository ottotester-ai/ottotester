/**
 * The linter's injected goto (Fix 7) opens the app's address as
 * `appUrl('/')`. The fix is saved to the test, and a saved test names pages
 * of the app by path, so the run supplies the address. `'/'` alone would
 * resolve like a link and drop any path in the address.
 */
import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { lintRunScripts, lintScript } from '@server/application/scriptProcessing/linter.js'
import { joinAppAddress } from '@server/domain/testCases/appAddress.js'

const NO_GOTO = "test('t', async ({ page }) => {\n  await page.getByRole('button').click()\n})\n"
const ADDED = "await page.goto(appUrl('/'));"

describe('the goto the linter adds to a test with no navigation', () => {
  it("opens the app's address with appUrl, never a full address, and imports it", () => {
    const { code } = lintScript(NO_GOTO, { file: 'tests/a.spec.ts' })
    expect(code).toContain(ADDED)
    expect(code).toContain("import { appUrl } from './app'")
    expect(code).not.toContain('http')
  })

  it('opens an app address that is a single page as that page, with no slash added', () => {
    const WEB_FORM = 'https://www.selenium.dev/selenium/web/web-form.html'
    const { code } = lintScript(NO_GOTO, { file: 'tests/a.spec.ts' })
    const path = /page\.goto\(appUrl\('([^']*)'\)\)/.exec(code)?.[1]
    expect(path).toBe('/')
    expect(joinAppAddress(path!, WEB_FORM)).toBe(WEB_FORM)
  })

  it("imports it from the spec's own depth", () => {
    expect(lintScript(NO_GOTO, { file: 'tests/_fixtures/admin.spec.ts' }).code).toContain("import { appUrl } from '../app'")
  })

  it('changes nothing on a second pass', () => {
    const first = lintScript(NO_GOTO, { file: 'tests/a.spec.ts' }).code
    expect(lintScript(first, { file: 'tests/a.spec.ts' }).code).toBe(first)
  })

  it('adds nothing when the test already navigates', () => {
    const src = "test('t', async ({ page }) => {\n  await page.goto('/')\n})\n"
    expect(lintScript(src).code).toBe(src)
  })

  it("adds it to the real test's body when the only goto is a hook's, past a commented-out test", () => {
    const hook = "test.afterEach(async ({ page }) => {\n  await cleanUpAfterTest({ exists: async () => { await page.goto('https://x.com/a/list'); return true }, remove: async () => {} })\n})\n"
    const old = "// test('old', async ({ page }) => {\n"
    const { code } = lintScript(hook + old + NO_GOTO)
    expect(code).toContain(hook + old)
    expect(code).toContain(`test('t', async ({ page }) => {\n    ${ADDED}\n  await page.getByRole('button').click()`)
    expect(code.split(ADDED)).toHaveLength(2)
  })

  describe('a workflow bundle, several tests in one file', () => {
    const bundle = (first: string, second: string) =>
      `test.describe.serial('Hire an employee', () => {\n  ${first}\n\n  ${second}\n})\n`

    it('adds a goto to each test that has none, even when an earlier one navigates', () => {
      const src = bundle(
        "test('a', async ({ page }) => {\n    await page.goto('https://x.com/a/list')\n  })",
        "test('b', async ({ page }) => {\n    await page.getByRole('button').click()\n  })",
      )
      const { code } = lintScript(src)
      expect(code).toContain(`test('b', async ({ page }) => {\n    ${ADDED}`)
      expect(code.split('page.goto(')).toHaveLength(3)
    })

    it('reaches a later page test when the first test takes no page', () => {
      const src = bundle(
        "test('setup', async () => {\n    expect(1).toBe(1)\n  })",
        "test('b', async ({ page }) => {\n    await page.getByRole('button').click()\n  })",
      )
      const { code } = lintScript(src)
      expect(code).toContain("test('setup', async () => {\n    expect(1).toBe(1)")
      expect(code).toContain(`test('b', async ({ page }) => {\n    ${ADDED}`)
    })
  })

  describe('when the test call is never closed, which Fix 5 cannot mend', () => {
    // No closing brace at all, so the missing `);` is not added either.
    const UNCLOSED = "test('t', async ({ page }) => {\n  await page.getByRole('button').click()\n"

    it('checks the whole file, as before: with no goto anywhere it still adds one', () => {
      const { code } = lintScript(UNCLOSED)
      expect(code).toContain(`test('t', async ({ page }) => {\n    ${ADDED}`)
    })

    it('checks the whole file, as before: a hook\'s goto then counts, and nothing is added', () => {
      const hook = "test.afterEach(async ({ page }) => {\n  await page.goto('https://x.com/a/list')\n})\n"
      const { code } = lintScript(hook + UNCLOSED)
      expect(code.split('page.goto(')).toHaveLength(2)
    })
  })
})

describe('linting the scripts in a run folder', () => {
  it('fixes a plain script, and leaves a link alone without following it', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-run-'))
    try {
      const runDir = path.join(root, 'run')
      fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
      const outside = path.join(root, 'server-file.spec.ts')
      fs.writeFileSync(outside, NO_GOTO)
      fs.writeFileSync(path.join(runDir, 'tests/a.spec.ts'), NO_GOTO)
      fs.symlinkSync(outside, path.join(runDir, 'tests/b.spec.ts'))

      const result = lintRunScripts(runDir)

      expect(result.modifiedFiles).toEqual([path.join(runDir, 'tests/a.spec.ts')])
      expect(fs.readFileSync(path.join(runDir, 'tests/a.spec.ts'), 'utf8')).toContain(ADDED)
      expect(fs.readFileSync(outside, 'utf8')).toBe(NO_GOTO)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
