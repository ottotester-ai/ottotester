/**
 * Post-processing lint/transform for generated Playwright test scripts.
 * Fixes common anti-patterns before execution:
 * - Replaces page.content() + regex with getByText/toContainText assertions
 * - Injects a leading goto to the app's address, `appUrl('/')`, when a
 *   test lacks any navigation (Playwright opens each test on about:blank,
 *   so locator calls find nothing until a goto runs)
 *
 * NOTE: page.waitForTimeout(N) is intentionally NOT rewritten — see the
 * commented-out "Fix 2" block below for rationale.
 */

import * as fs from 'fs'
import * as path from 'path'
import { sanitizeGotoLiterals } from './sanitizeGotoUrls.js'
import { testBodyRanges } from './specScanner.js'
import { ensureHelperImports } from './ensureHelperImports.js'
import { readSpecAt, writeSpecAt } from '@server/domain/testScripts/scriptWriter.js'

interface LintResult {
  code: string
  fixes: string[]
}

/** Extensions the generator actually produces — and older back-compat ones. */
const LINTABLE_EXTENSIONS = ['.spec.ts', '.spec.js', '.test.cjs', '.test.js']

export interface LintOptions {
  /** The spec's path in the run folder, such as `tests/a.spec.ts`, for the
   * import Fix 7 adds. A spec directly under `tests/` when absent. */
  file?: string
}

export function lintScript(code: string, options: LintOptions = {}): LintResult {
  const fixes: string[] = []
  let result = code

  // Fix 1: Replace page.content() + expect(content).toMatch(/pattern/)
  // with expect(page.getByText(/pattern/)).toBeVisible()
  const contentVarPattern = /const\s+(\w+)\s*=\s*await\s+page\.content\(\);?\n/g
  const contentVars = new Set<string>()
  let match
  while ((match = contentVarPattern.exec(result)) !== null) {
    contentVars.add(match[1])
  }

  if (contentVars.size > 0) {
    // Remove the page.content() line
    result = result.replace(/\s*const\s+\w+\s*=\s*await\s+page\.content\(\);?\n/g, '\n')

    for (const varName of contentVars) {
      // expect(content).toMatch(/pattern/)  →  await expect(page.getByText(/pattern/)).toBeVisible()
      result = result.replace(
        new RegExp(`expect\\(${varName}\\)\\.toMatch\\((/[^/]+/[gi]?)\\);?`, 'g'),
        (_, pattern) => {
          fixes.push(`Replaced page.content().toMatch(${pattern}) with getByText assertion`)
          return `await expect(page.getByText(${pattern})).toBeVisible();`
        }
      )

      // expect(content).not.toMatch(/pattern/)  →  await expect(page.getByText(/pattern/)).not.toBeVisible()
      result = result.replace(
        new RegExp(`expect\\(${varName}\\)\\.not\\.toMatch\\((/[^/]+/[gi]?)\\);?`, 'g'),
        (_, pattern) => {
          fixes.push(`Replaced page.content().not.toMatch(${pattern}) with getByText not.toBeVisible assertion`)
          return `await expect(page.getByText(${pattern})).not.toBeVisible();`
        }
      )
    }
  }

  // (Fix 2 removed): we used to rewrite `page.waitForTimeout(N)` to
  // `page.waitForLoadState('networkidle')`, but:
  //   - `networkidle` never resolves on apps with heartbeats, websockets,
  //     or periodic polling — which is most modern apps.
  //   - A short fixed delay is often the correct tool when waiting for
  //     UI animations / debounced handlers / async render settling that
  //     isn't tied to a network event.
  //   - The healer already treats `waitForTimeout` as deliberate and
  //     preserves it (see healer preservation rules in a7c7fe3). The
  //     linter rewriting what the healer preserves was two rules
  //     disagreeing on the same field.
  // Generator still prefers locator-based waits per the prompt; we only
  // avoid clobbering waitForTimeout when the generator chose it.

  // Fix 3: Replace hallucinated toHaveCountGreaterThan / toHaveCount({min:N}) with .first().toBeVisible()
  result = result.replace(
    /await\s+expect\(([^)]+)\)\.toHaveCountGreaterThan\(\d+\);?/g,
    (_, locator) => {
      fixes.push('Replaced hallucinated toHaveCountGreaterThan with .first().toBeVisible()')
      return `await expect(${locator}.first()).toBeVisible();`
    }
  )
  result = result.replace(
    /await\s+expect\(([^)]+)\)\.toHaveCount\(\s*\{[^}]*\}\s*\);?/g,
    (_, locator) => {
      fixes.push('Replaced toHaveCount({...}) (invalid signature) with .first().toBeVisible()')
      return `await expect(${locator}.first()).toBeVisible();`
    }
  )
  result = result.replace(
    /await\s+expect\(([^)]+)\)\.toBeGreaterThanOrEqual\(\d+\);?/g,
    (_, locator) => {
      fixes.push('Replaced toBeGreaterThanOrEqual on locator (Jest matcher, not Playwright) with .first().toBeVisible()')
      return `await expect(${locator}.first()).toBeVisible();`
    }
  )

  // Fix 4: Warn about page.content() usages that weren't caught above
  if (result.includes('page.content()')) {
    fixes.push('WARNING: page.content() still present — consider using role-based assertions instead')
  }

  // Fix 5: Unclosed test() call — script ends with } instead of });
  // This happens when the LLM omits the closing paren+semicolon
  const trimmed = result.trimEnd()
  if (trimmed.endsWith('}') && !trimmed.endsWith('});') && trimmed.includes('test(')) {
    result = trimmed + ');\n'
    fixes.push('Added missing closing );  for test() call')
  }

  // Fix 6: Strip transient query params from `page.goto('LITERAL')` and
  // `expect(page).toHaveURL('LITERAL')` calls. Analytics linker
  // params (`_gl`, `_ga`, `utm_*`, `gclid`, ...) and timestamp cache
  // busters captured during planner exploration are session-bound and
  // stale by the time the spec runs. Pure helper lives in
  // sanitizeGotoUrls.ts.
  const urlSanitize = sanitizeGotoLiterals(result)
  if (urlSanitize.events.length > 0) {
    result = urlSanitize.source
    for (const ev of urlSanitize.events) {
      fixes.push(`Stripped transient query params from ${ev.call}: ${ev.stripped.join(', ')}`)
    }
  }

  // Fix 7: Inject a leading goto when a test body has no navigation.
  // Playwright opens each test on about:blank; without a goto every
  // locator finds nothing and the test fails on the first action. Only
  // runs when the test body contains zero page.goto( calls — any existing
  // goto (absolute URL, relative path, template literal) is respected
  // as-is. The goto opens the base URL in full, not `'/'`: Playwright
  // resolves `'/'` like a link, so against `https://site/app/` it opens
  // `https://site/`, a page the test was never meant to start on.
  //
  // Each test body is one `testBodyRanges` finds, for the check and the
  // insertion both: a hook's goto (a cleanup lookup at the top of the file)
  // is not a test's navigation, a commented-out test never receives the
  // goto, and in a workflow bundle every test is checked on its own. With
  // no test call found, the whole file stands in for one body, as before.
  const ranges = testBodyRanges(result)
  // Match: test('...', async ({ page }) => {   or   test('...', async ({ page, context }) => {
  // Keep pattern tight — only one-arg variant that the generator emits.
  const testArrowOpen = /(test\s*\([^)]*,\s*async\s*\(\s*\{\s*page\b[^)]*\}\s*\)\s*=>\s*\{)/
  const insertAt: number[] = []
  if (ranges.length > 0) {
    for (const body of ranges) {
      if (/page\.goto\s*\(/.test(result.slice(body.start, body.end))) continue
      // Anchored at this test's call, so it can only match this test.
      const opener = new RegExp(testArrowOpen.source, 'y')
      opener.lastIndex = body.start
      const match = opener.exec(result)
      if (match && match.index + match[0].length <= body.end) insertAt.push(match.index + match[0].length)
    }
  } else if (!/page\.goto\s*\(/.test(result)) {
    const match = testArrowOpen.exec(result)
    if (match) insertAt.push(match.index + match[0].length)
  }
  if (insertAt.length > 0) {
    // The app's own address, never a full one: the fix is saved to the
    // test (`persistLintFixesToDb`), and a saved test names pages of the
    // app by path so the run supplies the address.
    // From the last test back, so an insertion never moves the next one.
    for (const at of insertAt.reverse()) {
      result = `${result.slice(0, at)}\n    await page.goto(appUrl('/'));${result.slice(at)}`
    }
    result = ensureHelperImports(result, options.file ?? 'tests/spec.spec.ts')
    fixes.push(`Injected leading page.goto() — ${insertAt.length === 1 ? 'test body had' : `${insertAt.length} test bodies had`} no navigation`)
  }

  return { code: result, fixes }
}

/**
 * Folders under a run's `tests/` the linter never touches:
 *   - `_cases`, the repository copy's saved tests, present when the run
 *     folder is that copy. It mirrors what is saved; the run's own spec
 *     files are linted instead.
 *   - `_shared`, a folder of a team's files that a repository copy made
 *     while OttoTester ran imported tests may still hold, until the copy's
 *     next sync removes it.
 */
const FOLDERS_NOT_LINTED = ['_cases', '_shared']

/**
 * Yield every lintable test file under a run directory. The generator
 * writes scripts into `tests/{suite}/*.spec.ts`, so this must walk
 * recursively — the previous single-level scan matched zero files for
 * modern runs (dead plumbing). `skip` holds absolute folders left out.
 */
function* walkTestFiles(root: string, skip: ReadonlySet<string> = new Set()): Generator<string> {
  if (!fs.existsSync(root)) return
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'out' || entry.name === 'test-results' || entry.name === 'html-report') continue
      if (skip.has(full)) continue
      yield* walkTestFiles(full, skip)
    } else if (LINTABLE_EXTENSIONS.some(ext => entry.name.endsWith(ext))) {
      yield full
    }
  }
}

export interface LintRunResult {
  linted: number
  totalFixes: number
  /** Absolute paths of files whose on-disk contents were modified.
   * Callers use this to persist the patched text back to the DB so
   * that future replays don't re-patch the same bugs every run. */
  modifiedFiles: string[]
}

/**
 * Lint all test scripts in a run directory, except those under
 * `FOLDERS_NOT_LINTED`. Returns the number of scripts modified and their
 * paths.
 */
export function lintRunScripts(runDir: string, options: LintOptions = {}): LintRunResult {

  let linted = 0
  let totalFixes = 0
  const modifiedFiles: string[] = []
  const skip = new Set(FOLDERS_NOT_LINTED.map(folder => path.join(runDir, 'tests', folder)))

  for (const filePath of walkTestFiles(runDir, skip)) {
    // Read and written without following a link: test code has run in
    // the folder. A link, or a file reached through one, is left alone.
    const original = readSpecAt(runDir, filePath)
    if (original === null) continue
    const file = path.relative(runDir, filePath).split(path.sep).join('/')
    const { code, fixes } = lintScript(original, { ...options, file })

    if (fixes.length > 0) {
      writeSpecAt(runDir, filePath, code)
      linted++
      totalFixes += fixes.length
      modifiedFiles.push(filePath)
    }
  }

  return { linted, totalFixes, modifiedFiles }
}
