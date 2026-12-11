/**
 * `ensureHelperImports` — defense-in-depth post-process for the
 * generator pipeline.
 *
 * The generator's prompt teaches the LLM to emit
 * `await claimRow('<setId>', '<column>')` (pool-mode runtime helper),
 * `await readExpectedValues('<setId>')` (expected-values-mode
 * runtime helper), and `await readInputs('<setId>')` (inputs-mode
 * runtime helper) in spec bodies. All three helpers live in the
 * same orchestrator-emitted `tests/shared-set.ts` file. The matching
 * import lines — `import { claimRow } from '<relative-path>/shared-set'`,
 * `import { readExpectedValues } from '<relative-path>/shared-set'`, and
 * `import { readInputs } from '<relative-path>/shared-set'` —
 * are NOT left to the LLM, because path resolution from a spec's
 * location to `tests/shared-set.ts` requires counting subdirectory
 * depth and the LLM has been observed to either skip the import or
 * guess a wrong path (in one observed case the LLM hallucinated
 * `'../expected-values'` as the module name, deriving it from the
 * symbol rather than the actual file). This module computes the
 * correct relative path mechanically and inserts a SINGLE combined
 * import line whenever the spec uses any of these helpers without
 * an existing import.
 *
 * The same holds for every helper file the orchestrator writes beside
 * the specs, so the fixer walks a list of them: `tests/shared-set.ts`,
 * `tests/numbers.ts` for the plan's number checks (`readNumber`,
 * `savedNumbers`, `expectNumber`), `tests/sorting.ts` for a sort check
 * (`expectSorted`), `tests/downloads.ts` for opening a
 * downloaded zip or PDF (`readZip`, `readPdfText`), and `tests/mail.ts`
 * for reading an email (`waitForEmail`). Each file gets the same steps
 * below.
 *
 * Runs BEFORE the typecheck gate in `application/agents/generator.ts`
 * so a missing import doesn't fail `tsc --noEmit` and waste a retry.
 * Pure, side-effect-free string transformation; safe to call on every
 * generated spec (the no-op early return handles specs that don't
 * use either helper).
 */

/** The runtime helpers that live in `tests/shared-set.ts`. Add a new
 * tuple here when a future runtime helper ships into the same module
 * and the LLM might emit it without the right import line. The
 * `callMarker` is the substring whose presence in the spec implies
 * the helper is used (typically `<name>(`). The `identifier` is the
 * named export the import must include. `async` marks one that returns a
 * promise, which a script must wait for (`findUnawaitedCode`). `check` marks
 * one that is a check in its own right, as an `expect` is (`CHECK_HELPERS`). */
const SHARED_SET_HELPERS = [
  // The unified data-read helper. Generated specs read
  // both typed-in and checked values through this one call; the import
  // is computed mechanically here for the same reason as the others.
  { identifier: 'readData', callMarker: 'readData(', async: true },
  // Legacy helpers — retired from new emission, kept in the auto-import
  // list until the helpers + endpoints are removed, so any
  // not-yet-regenerated spec still typechecks in the interim.
  { identifier: 'claimRow', callMarker: 'claimRow(', async: true },
  { identifier: 'readExpectedValues', callMarker: 'readExpectedValues(', async: true },
  { identifier: 'readInputs', callMarker: 'readInputs(', async: true },
] as const

/** The number-check helpers in `tests/numbers.ts` (`NUMBER_HELPER_SOURCE`). */
const NUMBER_HELPERS = [
  { identifier: 'readNumber', callMarker: 'readNumber(', async: true },
  { identifier: 'savedNumbers', callMarker: 'savedNumbers(' },
  { identifier: 'expectNumber', callMarker: 'expectNumber(', async: true, check: true },
] as const

/** The sort check in `tests/sorting.ts` (`SORT_HELPER_SOURCE`). */
const SORT_HELPERS = [
  { identifier: 'expectSorted', callMarker: 'expectSorted(', async: true, check: true },
] as const

/** The download readers in `tests/downloads.ts` (`DOWNLOAD_HELPER_SOURCE`).
 * Its watcher (`watchDownloads`, `checkDownloads`) is not here: the
 * executor adds those calls and their import to every spec copy at run
 * time, never to the stored script. */
const DOWNLOAD_HELPERS = [
  { identifier: 'readZip', callMarker: 'readZip(', async: true },
  { identifier: 'readPdfText', callMarker: 'readPdfText(', async: true },
] as const

/** The email helper in `tests/mail.ts` (`MAIL_HELPER_SOURCE`). */
const MAIL_HELPERS = [
  { identifier: 'waitForEmail', callMarker: 'waitForEmail(', async: true },
] as const

/** The hand-on helper in `tests/fixture-output.ts`
 * (`FIXTURE_OUTPUT_HELPER_SOURCE`, ADR 0041): a prerequisite test hands a
 * value the app made up on to the tests that need it. There is nothing to
 * read it back with: a script reads every value through `readData`. */
const HAND_ON_HELPERS = [
  { identifier: 'writeFixtureOutput', callMarker: 'writeFixtureOutput(', async: true },
] as const

/** The cleanup helpers in `tests/cleanup.ts` (`CLEANUP_HELPER_SOURCE`): a
 * test notes what it may have created, and removes it after itself. */
const CLEANUP_HELPERS = [
  { identifier: 'noteCreateAttempt', callMarker: 'noteCreateAttempt(' },
  { identifier: 'noteRemoved', callMarker: 'noteRemoved(' },
  { identifier: 'cleanUpAfterTest', callMarker: 'cleanUpAfterTest(', async: true },
] as const

/** The app's address in `tests/app.ts` (`APP_URL_HELPER_SOURCE`): a test
 * opens a page of the app as `appUrl('/login')`, under the run's address,
 * and checks the address it is at with `expectUrl(page, ...)`. */
const APP_HELPERS = [
  { identifier: 'appUrl', callMarker: 'appUrl(' },
  { identifier: 'expectUrl', callMarker: 'expectUrl(', async: true },
] as const

/** Every helper file written beside the specs, and the helpers in it.
 * `module` is the file name under `tests/`, without the extension. */
const HELPER_MODULES: ReadonlyArray<{ module: string; helpers: ReadonlyArray<{ identifier: string; callMarker: string; async?: true; check?: true }> }> = [
  { module: 'app', helpers: APP_HELPERS },
  { module: 'shared-set', helpers: SHARED_SET_HELPERS },
  { module: 'numbers', helpers: NUMBER_HELPERS },
  { module: 'sorting', helpers: SORT_HELPERS },
  { module: 'downloads', helpers: DOWNLOAD_HELPERS },
  { module: 'mail', helpers: MAIL_HELPERS },
  { module: 'fixture-output', helpers: HAND_ON_HELPERS },
  { module: 'cleanup', helpers: CLEANUP_HELPERS },
]

/** The helpers that are checks in their own right, called by name rather
 * than through `expect`: a spec whose only check is one of them has a check,
 * and a heal that drops one has dropped a check. The one list every check
 * counter reads (`countExpects`, `testsWithoutChecks`, `teamScriptChecks`),
 * so a new checking helper is counted everywhere by marking it here.
 * `expectUrl` is not in it: it counts by what it compares. */
export const CHECK_HELPERS: ReadonlySet<string> = new Set(HELPER_MODULES.flatMap(m => m.helpers.filter(h => h.check).map(h => h.identifier)))

/** The helpers that return a promise. */
export const ASYNC_HELPERS: ReadonlySet<string> = new Set(HELPER_MODULES.flatMap(m => m.helpers.filter(h => h.async).map(h => h.identifier)))

/** Insert `import { <helpers> } from '<relative-path>'` into the spec
 * source, once per helper file, whenever the spec uses helpers from it
 * but doesn't already import them. Builds a SINGLE combined import
 * line per file listing every helper the spec actually uses, so we
 * don't emit one import per helper. No-op when an existing import
 * statement already names ALL the helpers the spec uses (the import
 * doesn't need to be exclusive — it can have extra identifiers; we only
 * check that every needed identifier is named somewhere). */
export function ensureHelperImports(
  scriptCode: string,
  scriptRelativePath: string,
): string {
  for (const m of HELPER_MODULES) {
    scriptCode = ensureModuleImport(scriptCode, scriptRelativePath, m.module, m.helpers)
  }
  return scriptCode
}

/** The steps for one helper file. Comments below say `shared-set`, the
 * file they were written for; `module` stands in for it. */
function ensureModuleImport(
  scriptCode: string,
  scriptRelativePath: string,
  module: string,
  helpers: ReadonlyArray<{ identifier: string; callMarker: string }>,
): string {
  // Fast path: no usage of any helper, nothing to add.
  const usedHelpers = helpers.filter(h => scriptCode.includes(h.callMarker))
  if (usedHelpers.length === 0) return scriptCode

  // STEP 1 — strip hallucinated imports.
  //
  // The LLM has been observed to derive the import path from the helper
  // symbol name (e.g., `from '../lib/test-data'`, `from '../expected-values'`)
  // rather than the actual `tests/shared-set.ts` file. The identifier IS
  // named, but the module path is wrong, so the resulting spec carries
  // a broken `import` line that can't resolve. Without this step, the
  // missing-import check below sees the canonical-import regex fail
  // (because the path doesn't match `*shared-set*`), inserts a correct
  // canonical import, and the file ends up with TWO imports of the same
  // identifiers — cascading into a `Duplicate identifier` + `Cannot find
  // module` typecheck failure on every run.
  //
  // The strip pattern matches an `import { ... }` line that names ANY of
  // our shared-set helpers and is FROM a module path that does NOT
  // contain `shared-set`. Whole line is dropped (trailing newline too),
  // so the canonical insertion below lands cleanly. Multiline `g`-flag
  // pass handles the rare case of multiple hallucinated lines.
  //
  // Trailing-whitespace bound is `[ \t]*` (spaces/tabs only), NOT `\s*`
  // — `\s` includes `\n`, so `\s*\r?\n?` is greedy enough to consume
  // the newline plus any leading indentation of the NEXT line, which
  // would left-shift the line that follows the stripped import. Limit
  // to spaces/tabs before the optional line ending.
  const hallucinatedRe = new RegExp(
    // "Not the helper file" means not EXACTLY `(./ or ../)*<module>`. A
    // looser "path mentions the module" let `'./lib/numbers'` survive as
    // already imported while resolving to nothing.
    `^[ \\t]*import\\s*\\{[^}]*\\b(?:${helpers.map(h => h.identifier).join('|')})\\b[^}]*\\}\\s*from\\s*['"](?!(?:\\.{1,2}\\/)*${module}['"])[^'"]*['"];?[ \\t]*\\r?\\n?`,
    'gm',
  )
  scriptCode = scriptCode.replace(hallucinatedRe, '')

  // STEP 1.5 — CORRECT THE DEPTH of an existing shared-set import.
  //
  // The LLM has been observed to emit a shared-set import with the wrong
  // relative depth — e.g. `from '../shared-set'` for a spec that's actually
  // FLAT in `tests/` (which needs `./shared-set`). That import IS from a
  // `shared-set` path, so STEP 2 below treats the identifier as "already
  // imported" and leaves it untouched — but the path doesn't resolve, so the
  // spec fails to LOAD at run time and Playwright silently collects 0 tests
  // (the run then reports a misleading "0 passed, 0 failed, 0 skipped").
  // Rewrite the path of any existing shared-set import to the correct relative
  // depth for THIS spec's location. Idempotent — a no-op when already correct.
  const correctImportPath = computeImportPath(scriptRelativePath, module)
  scriptCode = scriptCode.replace(
    new RegExp(`(\\bfrom\\s*['"])(?:\\.{1,2}\\/)*${module}(['"])`, 'g'),
    (_match, pre: string, post: string) => `${pre}${correctImportPath}${post}`,
  )

  // STEP 2 — filter out helpers that are already imported. The regex
  // matches both `import { foo }` and `import { ..., foo, ... }` shapes;
  // the body of the braces is treated as opaque and we just confirm the
  // identifier is named in an import statement somewhere in the file
  // FROM a `shared-set` module path. Cheap regex — a stricter parse
  // isn't justified for v1.
  const missing = usedHelpers.filter(h => {
    const re = new RegExp(
      `^\\s*import\\s*\\{[^}]*\\b${h.identifier}\\b[^}]*\\}\\s*from\\s*['"](?:\\.{1,2}\\/)*${module}['"]`,
      'm',
    )
    return !re.test(scriptCode)
  })
  if (missing.length === 0) return scriptCode

  const importPath = computeImportPath(scriptRelativePath, module)
  const identifierList = missing.map(h => h.identifier).join(', ')
  const importLine = `import { ${identifierList} } from '${importPath}'\n`

  // Insert immediately before the first `import ` statement so the
  // new import lives alongside the existing ones (Playwright + helpers).
  // If no import exists (unlikely — the spec at minimum imports `test`
  // and `expect`), prepend the import AFTER any leading comment block
  // (the orchestrator's provenance header is one such block) so the
  // header stays at the very top of the file.
  const firstImport = /^import\s+/m.exec(scriptCode)
  if (firstImport) {
    return scriptCode.slice(0, firstImport.index) + importLine + scriptCode.slice(firstImport.index)
  }
  const afterLeadingComments = findEndOfLeadingCommentBlock(scriptCode)
  return scriptCode.slice(0, afterLeadingComments) + importLine + scriptCode.slice(afterLeadingComments)
}

/** Return the byte offset where leading comments end and "real" code
 * begins. Recognizes `//` line comments and `/* ... *​/` block
 * comments at the very top of the file, plus blank lines between
 * them. Stops at the first line that is neither a comment nor blank
 * — that's the insertion point.
 *
 * Used only when the spec has no existing `import` line (defensive
 * fallback path). The normal post-generation spec has multiple
 * imports, so the regex match above wins and this function isn't
 * exercised in practice — but the docstring promise is honored. */
function findEndOfLeadingCommentBlock(source: string): number {
  let i = 0
  const n = source.length
  while (i < n) {
    // Consume leading whitespace on the line.
    let j = i
    while (j < n && (source[j] === ' ' || source[j] === '\t')) j++
    // Blank line — advance past it and keep scanning.
    if (j < n && (source[j] === '\n' || source[j] === '\r')) {
      i = j + 1
      continue
    }
    // Line comment — advance to end of line.
    if (j + 1 < n && source[j] === '/' && source[j + 1] === '/') {
      const nl = source.indexOf('\n', j)
      if (nl === -1) return n
      i = nl + 1
      continue
    }
    // Block comment — advance to closing `*​/`.
    if (j + 1 < n && source[j] === '/' && source[j + 1] === '*') {
      const close = source.indexOf('*/', j + 2)
      if (close === -1) return n
      i = close + 2
      // Skip the rest of the line so the import doesn't land
      // mid-line if the block comment ends followed by code.
      while (i < n && source[i] !== '\n') i++
      if (i < n) i++
      continue
    }
    // First non-comment, non-blank line — insertion point.
    return i
  }
  return n
}

/** Compute the relative import path from a spec file to
 * `tests/shared-set.ts`. The orchestrator writes the helper at
 * `<runDir>/tests/shared-set.ts`; specs live at `tests/<...>/<name>.spec.ts`.
 *
 *   `tests/foo.spec.ts`            → `./shared-set`
 *   `tests/foo/bar.spec.ts`        → `../shared-set`
 *   `tests/foo/bar/baz.spec.ts`    → `../../shared-set`
 *
 * Normalizes backslashes for Windows paths the orchestrator may
 * carry through unchanged. Defensive against unexpected layouts —
 * falls back to `./shared-set` if the path doesn't start with
 * `tests/` (so generation continues even on a path-naming edge case;
 * a path mismatch surfaces as a tsc error at the typecheck gate
 * rather than a hard generation failure). Exported for the cleanup copies
 * a run writes beside a script (`prerequisiteCleanupSpec`), which import a
 * helper the script itself doesn't. */
export function computeImportPath(scriptRelativePath: string, module: string): string {
  const normalized = scriptRelativePath.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(p => p.length > 0)

  // Defensive guard: expect at minimum `tests/<file>` (two parts).
  if (parts.length < 2 || parts[0] !== 'tests') return `./${module}`

  // Path depth UNDER tests/. `tests/a.spec.ts` has parts ['tests','a.spec.ts']
  // → 0 levels up. `tests/sub/a.spec.ts` → 1 level up. Etc.
  const subdirDepth = parts.length - 2

  if (subdirDepth === 0) return `./${module}`
  return '../'.repeat(subdirDepth) + module
}
