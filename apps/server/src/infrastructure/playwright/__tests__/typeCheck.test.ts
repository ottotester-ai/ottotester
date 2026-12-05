/**
 * Typecheck runner diagnostic parsing.
 *
 * `typeCheckSpec` spawns `tsc`; the load-bearing pure logic is
 * `parseTscDiagnostics` — it must scope diagnostics to the generated
 * spec file only, dropping dependency / scaffold noise — and
 * `formatTypeCheckDiagnostics`, which renders the corrective block fed
 * back through the generator's retry loop.
 *
 * The last block runs the real compiler through `typeCheckSpec`, because
 * what it checks is which type definitions `tsc` loads, and only `tsc`
 * can say that. Sign-in specs read `process.env`, so Node's types must
 * load, and must also be installed in the production image.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { fileURLToPath } from 'url'
import { describe, it, expect, afterEach } from 'vitest'
import {
  parseTscDiagnostics,
  formatTypeCheckDiagnostics,
  typeCheckSpec,
} from '@server/infrastructure/playwright/typeCheck.js'

describe('parseTscDiagnostics', () => {
  it('parses a single diagnostic for the target spec', () => {
    const out =
      "tests/health/filter.spec.ts(2,54): error TS2339: Property 'setExtra' does not exist on type 'BrowserContext'."
    const diagnostics = parseTscDiagnostics(out, 'tests/health/filter.spec.ts')

    expect(diagnostics).toEqual([
      {
        line: 2,
        column: 54,
        code: 'TS2339',
        message: "Property 'setExtra' does not exist on type 'BrowserContext'.",
      },
    ])
  })

  it('keeps the inline "Did you mean" suggestion in the message', () => {
    const out =
      "tests/x.spec.ts(2,44): error TS2551: Property 'getByRol' does not exist on type 'Page'. Did you mean 'getByRole'?"
    const diagnostics = parseTscDiagnostics(out, 'tests/x.spec.ts')

    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0].code).toBe('TS2551')
    expect(diagnostics[0].message).toContain("Did you mean 'getByRole'?")
  })

  it('drops diagnostics from files other than the target spec (scaffold / dependency noise)', () => {
    const out = [
      'node_modules/@playwright/test/index.d.ts(10,5): error TS1005: ; expected.',
      "tests/x.spec.ts(2,44): error TS2339: Property 'foo' does not exist on type 'Page'.",
      'tests/seed.spec.ts(3,1): error TS2304: Cannot find name bar.',
    ].join('\n')
    const diagnostics = parseTscDiagnostics(out, 'tests/x.spec.ts')

    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0].line).toBe(2)
    expect(diagnostics[0].message).toContain("Property 'foo'")
  })

  it('matches the target spec regardless of path separator style', () => {
    // tsc on Windows emits backslash paths; the relative spec is passed
    // with forward slashes. Match on basename so the two agree.
    const out =
      "tests\\health\\filter.spec.ts(5,10): error TS2345: Argument type mismatch."
    const diagnostics = parseTscDiagnostics(out, 'tests/health/filter.spec.ts')

    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0].code).toBe('TS2345')
  })

  it('returns no diagnostics for clean tsc output', () => {
    expect(parseTscDiagnostics('', 'tests/x.spec.ts')).toEqual([])
  })
})

describe('formatTypeCheckDiagnostics', () => {
  it('renders one file:line:col TSxxxx message per line', () => {
    const block = formatTypeCheckDiagnostics('tests/x.spec.ts', [
      { line: 2, column: 44, code: 'TS2339', message: "Property 'foo' does not exist." },
      { line: 7, column: 3, code: 'TS2345', message: 'Argument type mismatch.' },
    ])
    expect(block).toBe(
      "tests/x.spec.ts:2:44 TS2339 Property 'foo' does not exist.\n" +
      'tests/x.spec.ts:7:3 TS2345 Argument type mismatch.',
    )
  })
})

describe('typeCheckSpec with the real compiler', () => {
  const runDirs: string[] = []
  afterEach(() => {
    for (const dir of runDirs.splice(0)) {
      // Remove the node_modules link first, so deleting the folder can
      // never reach into the server's own node_modules through it.
      try { fs.unlinkSync(path.join(dir, 'node_modules')) } catch { /* no link */ }
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  /** A run folder holding one spec, the way a run lays it out. */
  function runDirWith(spec: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'typecheck-'))
    runDirs.push(dir)
    fs.mkdirSync(path.join(dir, 'tests', '_fixtures'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'tests', '_fixtures', 'login-as-admin.spec.ts'), spec)
    return dir
  }

  it('passes a sign-in spec that reads its values from process.env', async () => {
    const dir = runDirWith([
      "import { test } from '@playwright/test'",
      "test('Login as Admin', async ({ page }) => {",
      "  await page.locator('#email').fill(process.env.AUTH_ADMIN_USERNAME ?? '')",
      "  await page.locator('#password').fill(process.env.AUTH_ADMIN_PASSWORD ?? '')",
      '})',
      '',
    ].join('\n'))
    const result = await typeCheckSpec(dir, 'tests/_fixtures/login-as-admin.spec.ts')
    expect(result.diagnostics).toEqual([])
    expect(result.ok).toBe(true)
  }, 120_000)

  it('still reports a name that does not exist', async () => {
    const dir = runDirWith([
      "import { test } from '@playwright/test'",
      "test('Login as Admin', async ({ page }) => {",
      "  await page.locator('#email').fill(notDefinedAnywhere)",
      '})',
      '',
    ].join('\n'))
    const result = await typeCheckSpec(dir, 'tests/_fixtures/login-as-admin.spec.ts')
    expect(result.ok).toBe(false)
    expect(result.diagnostics.map(d => d.code)).toEqual(['TS2304'])
  }, 120_000)

  it('ships Node type definitions with the server, not only in development', () => {
    // The production image installs with --prod, which leaves out every
    // dev-only dependency. Without Node's types there, the check above
    // fails on `process` in production whatever the command line says.
    const pkg = JSON.parse(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../package.json'), 'utf-8')) as {
      name: string
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    expect(pkg.name).toBe('@ottotester/server')
    expect(pkg.dependencies?.['@types/node']).toBeDefined()
    expect(pkg.devDependencies?.['@types/node']).toBeUndefined()
  })
})
