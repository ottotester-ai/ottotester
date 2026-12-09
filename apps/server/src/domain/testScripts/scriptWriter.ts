/**
 * Spec files of TestScripts: write saved scripts into a run folder as spec
 * files, and persist lint fixes back to Mongo.
 *
 * Owns the rules about one spec file: where it goes (`specFileFor`), its
 * provenance header and helper imports, the suite wrapper, the skip-rest
 * bundle, and the post-lint write-back of disk changes into the canonical
 * Mongo record.
 *
 * Lives under `domain/testScripts/` (not `application/pipeline/`) because
 * these are TestScript rules, which the generator and the "All rows" runner
 * use too. Setting up a whole run folder (its config, helper files, setup
 * steps and prerequisite tests) is the pipeline's job, in
 * `application/pipeline/runArtifacts.ts`, which calls in here.
 */
import * as fs from 'fs'
import * as path from 'path'
import { ensureProvenanceHeader, extractTestCaseIdFromHeader } from './provenanceHeader.js'
import * as testScriptRepo from './scriptRepository.js'
import { isReservedRunPath } from '@server/infrastructure/playwright/runFolderNames.js'
import { PARSED_FILE_LIMIT_BYTES, readFileUnder, writeFileInFolder } from '@server/infrastructure/pathSafety.js'
import type { ITestScript } from './scriptRepository.js'
// Normalize the shared-set import depth to each spec's actual location
// before materializing. A stored spec may carry a wrong-depth import
// (`../shared-set` on a flat `tests/` spec) that fails to load and makes
// Playwright silently collect 0 tests; this self-heals it at replay/resume/
// heal. It is this file's one import from the application layer.
import { ensureHelperImports } from '@server/application/scriptProcessing/ensureHelperImports.js'

/** Where a test's spec goes in a run folder: its declared file, or a name
 * made from its test name. The one rule, used both to write a spec and to
 * find it again when the run groups are built. */
export function specFileFor(name: string, declaredFile?: string): string {
  if (declaredFile) return declaredFile
  const safeName = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return `tests/${safeName}.spec.ts`
}

/** A run stopped because a test's file would put its spec outside the run
 * folder, or in its output folder, from before such a file was refused on
 * save. Its message is plain and says what to do, so the run page shows
 * it. */
export class UnsafeSpecFileError extends Error {
  constructor(testName: string) {
    super(`The test "${testName}" is saved with a file outside the tests folder, so this run stopped. Delete the test and create it again to give it another file.`)
    this.name = 'UnsafeSpecFileError'
  }
}

/** The full path of a spec in a run folder, checked to stay inside it and
 * out of its output folder, where test code may write. Every place that
 * writes a spec at a test's file goes through here: the file is saved
 * data, checked on save, and checked again where it is used in case an
 * older row slipped past. Throws `UnsafeSpecFileError`. */
export function specPathIn(runDir: string, filename: string, testName: string): string {
  const root = path.resolve(runDir)
  const filepath = path.resolve(root, filename)
  const rel = path.relative(root, filepath)
  // `..` as a whole first part only: a file named `..login.spec.ts` stays inside.
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new UnsafeSpecFileError(testName)
  if (isReservedRunPath(rel)) throw new UnsafeSpecFileError(testName)
  return filepath
}

/**
 * Write a spec at a test's file in a run folder: checked by `specPathIn`,
 * then written by `writeFileInFolder`, which makes the folders on the way
 * and follows no link at the file or at any folder. The one way a spec is
 * written, because some writes come after test code has run in the folder
 * (the later data rows, a Resume). Returns the spec's full path.
 */
export function writeSpecIn(runDir: string, filename: string, testName: string, code: string): string {
  const filepath = specPathIn(runDir, filename, testName)
  writeSpecAt(runDir, filepath, code)
  return filepath
}

/** Write a file at a full path already checked to be inside the run
 * folder (from `specPathIn`, or found by walking it), the way
 * `writeSpecIn` does: no link at the file or on the way is followed. */
export function writeSpecAt(runDir: string, filepath: string, code: string): void {
  writeFileInFolder(runDir, path.relative(path.resolve(runDir), filepath), code)
}

/** Read a spec in a run folder without following a link at it or on the
 * way to it. Null when it is missing, or not a plain file reached that
 * way: test code has run in the folder and could have left a link. */
export function readSpecAt(runDir: string, filepath: string): string | null {
  try {
    return readFileUnder(runDir, filepath, PARSED_FILE_LIMIT_BYTES, 'utf-8')
  } catch {
    return null
  }
}

/** The first line of a skip-the-rest bundle. */
const BUNDLE_HEADER = '// @ottotester:workflow-bundle'

/** The header line that lists the tests in a skip-the-rest bundle. */
const BUNDLE_TESTS_PREFIX = '// testCaseIds: '

/** The tests a spec holds, by id: the one its provenance header names, or
 * the members a skip-the-rest bundle's header lists. Empty for a spec with
 * neither. */
export function specTestCaseIds(source: string): string[] {
  const own = extractTestCaseIdFromHeader(source)
  if (own) return [own]
  if (!source.startsWith(BUNDLE_HEADER)) return []
  const line = source.split('\n', 10).find(l => l.startsWith(BUNDLE_TESTS_PREFIX))
  return line ? line.slice(BUNDLE_TESTS_PREFIX.length).split(',').map(id => id.trim()).filter(Boolean) : []
}

export async function persistLintFixesToDb(
  modifiedFiles: string[],
  applicationId: string,
  variantId: string,
  runId: string,
  logFn: (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void,
): Promise<number> {
  if (modifiedFiles.length === 0) return 0

  let byName: Map<string, string[]> | null = null
  const ensureNameIndex = async () => {
    if (byName) return byName
    const all = await testScriptRepo.findScriptNameIndexForVariant(applicationId, variantId)
    const index = new Map<string, string[]>()
    for (const s of all) {
      const arr = index.get(s.name) || []
      arr.push(s._id)
      index.set(s.name, arr)
    }
    byName = index
    return byName
  }

  let persisted = 0
  for (const filePath of modifiedFiles) {
    let code: string
    try { code = fs.readFileSync(filePath, 'utf-8') } catch { continue }

    const testCaseId = extractTestCaseIdFromHeader(code)
    if (testCaseId) {
      const ok = await testScriptRepo.applyLinterScriptCode(
        { applicationId, variantId, testCaseId },
        code,
        runId,
      )
      if (ok) persisted++
      else logFn('debug', `Linter persist: header said testCaseId=${testCaseId} but no matching TestScript`)
      continue
    }

    const nameMatch = code.match(/test\s*\(\s*['"`]([^'"`\n]+)['"`]/)
    if (!nameMatch) {
      logFn('debug', `Linter persist: no provenance header AND no parseable test name in ${path.relative(process.cwd(), filePath)}`)
      continue
    }
    const testName = nameMatch[1]
    const index = await ensureNameIndex()
    const candidates = index.get(testName)
    if (!candidates || candidates.length === 0) {
      logFn('debug', `Linter persist (fallback): no TestScript matched name "${testName}"`)
      continue
    }
    if (candidates.length > 1) {
      logFn('debug', `Linter persist (fallback): ${candidates.length} TestScripts share name "${testName}" — skipping`)
      continue
    }
    if (await testScriptRepo.applyLinterScriptCode({ _id: candidates[0] }, code, runId)) persisted++
  }
  return persisted
}

/**
 * Write saved scripts into a run folder, one spec file each, and return
 * each script's id by its test name (the run's manifest entries).
 *
 * Only the files: the config, helpers and sign-in scripts are the
 * caller's. `writeScriptsToDisk` sets those up for a run that only
 * replays; a Resume that also generates already has them, and adds the
 * saved scripts it runs again through this alone, since setting the
 * folder up again would undo what generation wrote.
 *
 * A script lands at its test's declared file, else at a name made from
 * its test name. Its code gets the provenance header and helper imports
 * fixed for that depth, and that form is saved back as the stored code.
 * A suite name wraps the file in a `test.describe` on disk only.
 */
export async function writeSpecFiles(
  scripts: readonly ITestScript[],
  runDir: string,
  fileByTestCaseId: ReadonlyMap<string, string>,
  suiteName?: string,
): Promise<Map<string, string>> {
  const scriptIdByName = new Map<string, string>()
  for (const ts of scripts) {
    const filename = specFileFor(ts.name, fileByTestCaseId.get(ts.testCaseId))
    // Checked before anything else, so a refused file stops the run first.
    specPathIn(runDir, filename, ts.name)

    // Normalize the shared-set import to THIS spec's depth before
    // writing, so a stored wrong-depth import (which makes Playwright silently
    // collect 0 tests) self-heals at replay/resume/heal.
    const headeredCode = ensureHelperImports(
      ensureProvenanceHeader(ts.scriptCode, ts.testCaseId),
      filename,
    )
    const diskCode = suiteName ? wrapInSuiteDescribe(headeredCode, suiteName) : headeredCode
    writeSpecIn(runDir, filename, ts.name, diskCode)
    if (headeredCode !== ts.scriptCode) {
      // Persist the headered + import-normalized (un-wrapped) form as canonical
      // — the suite wrapper is runtime-only and must not leak into stored code.
      await testScriptRepo.setScriptCode(ts._id.toString(), headeredCode)
    }
    scriptIdByName.set(ts.name, ts._id.toString())
  }
  return scriptIdByName
}

/**
 * Wrap a generated Playwright spec in `test.describe('<suite>', () => { … })`.
 *
 * Imports + provenance comments stay at file scope; only the
 * `test(...)` / `test.beforeAll(...)` / etc. calls move inside the
 * describe block. No-op if the source already contains a top-level
 * `test.describe(` (defense against double-wrap on re-emits).
 */
function wrapInSuiteDescribe(source: string, suiteName: string): string {
  if (/(^|\n)test\.describe\(/.test(source)) return source
  const m = source.match(/(^|\n)(test(?:\(|\.(?:beforeAll|afterAll|beforeEach|afterEach)\())/)
  if (!m || m.index === undefined) return source
  const splitAt = m.index + m[1].length
  const before = source.slice(0, splitAt)
  const body = source.slice(splitAt)
  const indentedBody = body.split('\n').map(l => l.length > 0 ? '  ' + l : l).join('\n')
  const safeName = suiteName.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  return `${before}test.describe('${safeName}', () => {\n${indentedBody}\n});\n`
}

/**
 * Bundle skip-rest workflow members into a single Playwright spec
 * file wrapped in `test.describe.serial(...)`.
 *
 * Why bundle: `test.describe.serial` is Playwright's mechanism for
 * "run these tests in order; skip the rest if one fails." The
 * mechanism only operates on tests in the SAME describe block in
 * the SAME file. Tests written to separate files run independently
 * regardless of describe nesting, so skip-rest semantics require
 * physical bundling.
 *
 * What we do:
 *   1. Strip top-level `import` lines from each member's scriptCode
 *      (so we can dedupe and emit one set at the bundle's top).
 *   2. Strip any leading provenance header (`// @ottotester:...`)
 *      from each member — we emit a single bundle-level provenance
 *      block at the top with per-step markers above each test.
 *   3. Indent each member's remaining body inside the
 *      `test.describe.serial(...)` block.
 *
 * What we DON'T do (known v1 limitations, documented for future):
 *   - Detect name collisions between members' module-scope helpers.
 *     If two members both declare `const foo = ...` at module scope,
 *     the bundle won't compile. The simple skip-rest case (test()
 *     calls only) covers the common case; collisions would surface
 *     as a typecheck error at run time.
 *   - Handle multi-line `import` statements. A `\n`-broken import
 *     would leak its tail into the body section. Real scripts use
 *     single-line imports — rare edge case.
 *
 * The pure body+imports split is shared with `wrapInSuiteDescribe`
 * in spirit but kept separate here because the bundle's input is N
 * scripts, not one.
 */
export interface BundleSkipRestWorkflowInput {
  /** Suite must be `isWorkflow === true` && `onMemberFailure === 'skip-rest'`. */
  suite: { _id: string; name: string; testCaseIds: string[]; workflowMetadata?: Map<string, { stepLabel: string }> | Record<string, { stepLabel: string }> }
  /** Member scripts. Caller resolves them; this function does NOT
   * fetch from the DB or reorder. Order is the caller's responsibility
   * — typically the order matching `suite.testCaseIds`. */
  scripts: Array<{ _id: string; testCaseId: string; name: string; scriptCode: string }>
}

export interface BundleSkipRestWorkflowResult {
  filename: string
  code: string
}

export function bundleSkipRestWorkflow(input: BundleSkipRestWorkflowInput): BundleSkipRestWorkflowResult {
  const { suite, scripts } = input
  const safeSlug = suite.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'workflow'
  const filename = `tests/${safeSlug}.workflow.spec.ts`

  // Read stepLabel for each member from the workflowMetadata map.
  // Handles both Map and Record shapes (Mongoose's lean projection
  // can return either depending on context).
  function stepLabelFor(testCaseId: string): string | null {
    const md = suite.workflowMetadata
    if (!md) return null
    if (md instanceof Map) return md.get(testCaseId)?.stepLabel ?? null
    return md[testCaseId]?.stepLabel ?? null
  }

  // Strip top-level imports + leading provenance from each member.
  // The remaining body (helpers + test() calls + closing braces) gets
  // indented and dropped into the describe.serial block.
  const seenImports = new Set<string>()
  const importOrder: string[] = []
  const memberBodies: string[] = []

  for (const script of scripts) {
    const { imports, body } = splitImportsAndBody(script.scriptCode)
    for (const imp of imports) {
      if (!seenImports.has(imp)) {
        seenImports.add(imp)
        importOrder.push(imp)
      }
    }

    const stepLabel = stepLabelFor(script.testCaseId)
    const stepMarker = stepLabel
      ? `  // ── Step: ${stepLabel} (${script.name}, testCaseId: ${script.testCaseId}) ──`
      : `  // ── ${script.name} (testCaseId: ${script.testCaseId}) ──`

    const indented = body.trimEnd().split('\n')
      .map(l => l.length > 0 ? '  ' + l : l)
      .join('\n')

    memberBodies.push(`${stepMarker}\n${indented}`)
  }

  // Workflow-level provenance header so a reader (or the linter, or
  // a future tool) can identify this as a generated bundle and see
  // which suite produced it.
  const provenanceHeader =
    `${BUNDLE_HEADER}\n` +
    `// suiteId: ${suite._id}\n` +
    `// workflow: ${suite.name}\n` +
    // The tests it was written from, for a reader that asks what the run
    // runs (`specTestCaseIds`).
    `${BUNDLE_TESTS_PREFIX}${scripts.map(s => s.testCaseId).join(', ')}\n` +
    `// skip-rest: true\n` +
    `// Generated bundle — DO NOT EDIT. Source TestScripts are in Mongo.\n`

  const importsBlock = importOrder.length > 0 ? importOrder.join('\n') + '\n\n' : ''

  // `test.describe.serial(...)` is the mechanism that delivers
  // cascade-skip semantics — when an earlier test fails, Playwright
  // skips the remaining ones in the same serial block.
  const safeName = suite.name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  const describeBlock =
    `test.describe.serial('${safeName}', () => {\n` +
    memberBodies.join('\n\n') + '\n' +
    `})\n`

  const code = provenanceHeader + '\n' + importsBlock + describeBlock

  return { filename, code }
}

/** Pure helper: separate a script's top-level `import` lines from
 * the rest of its body. Lines whose `trim()` starts with `import `
 * are imports; everything else is body (preserved verbatim, line
 * order intact).
 *
 * Doesn't handle multi-line imports; rare in generated specs. */
function splitImportsAndBody(source: string): { imports: string[]; body: string } {
  const lines = source.split('\n')
  const imports: string[] = []
  const bodyLines: string[] = []
  for (const line of lines) {
    if (line.trim().startsWith('import ')) {
      imports.push(line.trim())
    } else {
      bodyLines.push(line)
    }
  }
  return { imports, body: bodyLines.join('\n') }
}
