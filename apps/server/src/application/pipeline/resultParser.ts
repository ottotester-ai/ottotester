/**
 * Result parsing utilities — extract failures from Playwright results.json
 * and resolve test case IDs from result names.
 */
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'
import { PARSED_FILE_LIMIT_BYTES, readFileUnder } from '@server/infrastructure/pathSafety.js'
import * as fs from 'fs'
import * as path from 'path'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { extractTestCaseIdFromHeader } from '@server/domain/testScripts/provenanceHeader.js'
import { representativeCopy } from '@server/infrastructure/playwright/copyOutcomes.js'
import { resultKeyOf } from '@server/infrastructure/playwright/resultKey.js'
import type { TestExecutionStatus } from '@server/db/models/TestExecution.js'
import { copiesByProject, copyTestKey, testsWithCopies } from './postProcessor.js'
import type { FailureArtifacts } from '@server/infrastructure/playwright/failureGrounding.js'
import { stripAnsi } from './ansi.js'
import type { LoadError } from './runLogLines.js'

/**
 * Resolve a Playwright failure back to the test case it came from.
 *
 * Order matters, and it is deliberately canonical-first:
 *
 *   1. the spec's own provenance header — the id the generator stamped
 *   2. the row-name map        \  legacy, name-based, kept for specs written
 *   3. the script-name map     /  before headers and for callers with no runDir
 *
 * Only step 1 is identity. Steps 2 and 3 compare DISPLAY STRINGS, and the two
 * strings routinely differ: a curated sign-in helper is titled by its template
 * ("Login as grantee via Login.gov") while its row may be named by the planner
 * ("Login as grantee"). `testNameToId` therefore misses. `replayScriptIdByName`
 * is keyed by script name and would match — but it is only populated on resume,
 * replay, and suite runs, so on a generation run it is empty.
 *
 * With both unavailable the caller got `undefined`, and the healer could not
 * see that the failing test was a curated fixture it must not edit. The gate
 * fired correctly on one variant's resume runs and silently did not fire on
 * its generation run, which is what made it look intermittent.
 *
 * Names also cannot distinguish two tests that share a title, so even
 * populating the missing map would leave identity resting on uniqueness that
 * nothing enforces. The header does not have either problem.
 */
export async function resolveTestCaseId(
  testName: string,
  replayScriptIdByName: Map<string, string>,
  testNameToId: Map<string, string>,
  /** Where the failing spec lives, so its canonical id can be read. Optional
   * only because older callers predate it; supplying it is what makes
   * resolution trustworthy. */
  fromSpec?: { runDir: string; file: string },
): Promise<string | undefined> {
  const canonical = fromSpec && readProvenanceTestCaseId(fromSpec.runDir, fromSpec.file)
  if (canonical) return canonical

  const direct = testNameToId.get(testName)
  if (direct) return direct
  const scriptId = replayScriptIdByName.get(testName)
  if (!scriptId) return undefined
  return testScriptRepo.findTestCaseIdByScriptId(scriptId)
}

/**
 * Read the canonical testCaseId out of a spec file on disk. `file` is
 * relative to the run folder, as a failure names it, or absolute, as a
 * result does.
 *
 * The generator writes it as the first line and marks it auto-managed; the
 * healer already requires the file to exist before it does anything, so at
 * heal time it is always readable. Returns null for a missing file, a spec
 * predating the header, or any read error — the caller then falls back to the
 * name maps rather than failing outright. The health update reads it too,
 * so two tests that share a title each write to their own script.
 */
export function readProvenanceTestCaseId(runDir: string, file: string): string | null {
  if (!file) return null
  try {
    const full = path.resolve(runDir, file)
    if (!fs.existsSync(full)) return null
    return extractTestCaseIdFromHeader(fs.readFileSync(full, 'utf-8'))
  } catch {
    return null
  }
}

/** One failure the healer works from. `artifacts` is set for a test that
 * ran in an own copy of a chain (ADR 0041): the failing copy's own result
 * folder and trace, so its evidence is never another copy's. */
export interface ParsedFailure {
  file: string
  testName: string
  error: string
  failedLine?: number
  failedSelector?: string
  artifacts?: FailureArtifacts
  /** When the failing execution started, from the result's `startTime`.
   * The healer reads the test mailbox from then on: an email the failed
   * test made the app send arrived after it. */
  startedAt?: string
}

/** The result folder and trace one execution's attachments point at, from
 * results.json. Playwright writes the error context, screenshot and trace
 * of one execution into one folder under `test-results/`. */
function artifactsOf(lastResult: any, root: string): FailureArtifacts {
  const attachments: any[] = lastResult?.attachments || []
  const pathOf = (name: string) => attachments.find(a => a?.name === name && typeof a.path === 'string')?.path as string | undefined
  const anchor = pathOf('error-context') ?? pathOf('screenshot') ?? pathOf('trace')
  const tracePath = pathOf('trace')
  return { root, ...(anchor ? { dir: path.dirname(anchor) } : {}), ...(tracePath ? { tracePath } : {}) }
}

/**
 * The spec file a result, a failure or a heal attempt belongs to, as one
 * absolute path, or undefined when it names none. A result carries its
 * file absolute, a failure and an attempt relative to the run folder
 * (`tests/...`). The one way the run tells two tests apart: two can share a
 * title, never a file.
 */
export function specPathOf(runDir: string, t: { file?: string }): string | undefined {
  return t.file ? path.resolve(runDir, t.file) : undefined
}

/**
 * A test's one identity in a run: its spec file (`specPathOf`) and its
 * title, a result's `name` or a failure's or an attempt's `testName`. A
 * workflow bundle holds several tests in one file, and two files can hold
 * tests that share a title; the pair is never shared.
 *
 * The same pair as `resultKeyOf`, with the file as a full path: the heal
 * steps and the cleanup records build these keys inside the server, some
 * without the run folder at hand. The run's manifest, the reporter and the
 * health write use `resultKeyOf`'s run-relative file. The two never meet.
 */
export function testKeyOf(runDir: string, t: { file?: string; testName?: string; name?: string }): string {
  return resultKeyOf(specPathOf(runDir, t) ?? '', t.testName ?? t.name ?? '')
}

/**
 * The failures in results.json the healer and its checks read, one per
 * test. A test that ran in more than one copy of a chain (ADR 0041) gives
 * one failure: the failing copy its result speaks for (`representativeCopy`,
 * the first failing copy in project order), with that copy's own error and
 * `artifacts`. A test with no copies is read exactly as before.
 * `resultsPath` is a narrowed check's own results.json; a failure's `file`
 * is relative to the run folder either way.
 */
export function parseFailuresFromResultsJson(runDir: string, resultsPath = path.join(runOutputDir(runDir), 'results.json')): ParsedFailure[] {
  if (!fs.existsSync(resultsPath)) return []

  const raw = JSON.parse(readFileUnder(runOutputDir(runDir), resultsPath, PARSED_FILE_LIMIT_BYTES, 'utf-8'))
  const copies = copiesByProject(raw)
  const withCopies = testsWithCopies(raw, copies)
  const failures: ParsedFailure[] = []

  /** One execution's failure, with its Playwright status, or null when it
   * passed or carries no error. */
  function failureOf(suite: any, spec: any, test: any): (ParsedFailure & { status: TestExecutionStatus; lastResult: any }) | null {
    const lastResult = test.results?.[test.results.length - 1]
    if (lastResult?.status === 'passed') return null

    // Strip ANSI escapes at the parse source. Playwright's
    // colorized reporter leaks raw escape sequences into the
    // error text; sanitizing here keeps `failure.error` clean for
    // every downstream consumer — RAG retrieval queries, run
    // logs, hint-extraction prompts, the `hintRetrievals` audit
    // log — without each one re-patching the same noise. Done
    // before the line/selector regexes below so they match the
    // clean text.
    const errorMsg = stripAnsi(
      lastResult?.error?.message || lastResult?.errors?.[0]?.message || '',
    )
    if (!errorMsg) return null

    let failedLine: number | undefined
    const lineMatch = errorMsg.match(/:(\d+):\d+/)
    if (lineMatch) failedLine = parseInt(lineMatch[1])

    let failedSelector: string | undefined
    const selectorMatch = errorMsg.match(/waiting for (get\w+\([^)]+\)|locator\([^)]+\))/)
    if (selectorMatch) failedSelector = selectorMatch[1]

    const rawFile = suite.file || spec.file || ''
    const startedAt = typeof lastResult?.startTime === 'string' && !Number.isNaN(Date.parse(lastResult.startTime)) ? lastResult.startTime : undefined
    return {
      file: rawFile ? path.join('tests', rawFile) : '',
      testName: spec.title || test.title || 'Unknown test',
      error: errorMsg,
      failedLine,
      failedSelector,
      ...(startedAt ? { startedAt } : {}),
      status: (lastResult?.status ?? 'failed') as TestExecutionStatus,
      lastResult,
    }
  }

  // Every failing execution, in report order. A test's copies are separate
  // entries of the report, so they are grouped by `copyTestKey`.
  type Found = NonNullable<ReturnType<typeof failureOf>> & { key: string; copy?: string; order?: number }
  const found: Found[] = []
  function walkSuites(suites: any[]) {
    for (const suite of suites) {
      for (const spec of suite.specs || []) {
        for (const test of spec.tests || []) {
          const failure = failureOf(suite, spec, test)
          const copy = copies.get(test.projectName)
          if (failure) found.push({ ...failure, key: copyTestKey(spec.file || suite.file, spec.title), copy: copy?.copy, order: copy?.order })
        }
      }
      if (suite.suites) walkSuites(suite.suites)
    }
  }
  walkSuites(raw.suites || [])

  // A test with copies gives the one failure its result speaks for, where
  // its first failure was; any other test, each failure, as before.
  const emitted = new Set<string>()
  for (const f of found) {
    const inCopies = withCopies.has(f.key)
    if (inCopies && emitted.has(f.key)) continue
    emitted.add(f.key)
    const chosen = inCopies ? representativeCopy(found.filter(o => o.key === f.key))! : f
    const { status: _status, lastResult, copy: _copy, order: _order, key: _key, ...failure } = chosen
    failures.push(inCopies ? { ...failure, artifacts: artifactsOf(lastResult, runOutputDir(runDir)) } : failure)
  }
  return failures
}

/**
 * The test files that didn't compile or load, from results.json's top-level
 * `errors`, where Playwright puts an error that belongs to no one test. Each
 * keeps the compiler's message with the code around the line under it
 * (Playwright's `snippet`, kept apart from the message), without color
 * codes, and where it is, with
 * the file relative to the run's folder (`tests/login.spec.ts`). Empty when
 * there is no results.json, it can't be read, or it holds no such errors:
 * the caller then says only that a test failed to load.
 */
export function parseLoadErrorsFromResultsJson(runDir: string, resultsPath = path.join(runOutputDir(runDir), 'results.json')): LoadError[] {
  let raw: { errors?: unknown }
  try {
    if (!fs.existsSync(resultsPath)) return []
    raw = JSON.parse(readFileUnder(runOutputDir(runDir), resultsPath, PARSED_FILE_LIMIT_BYTES, 'utf-8'))
  } catch {
    return []
  }
  if (!Array.isArray(raw?.errors)) return []
  const errors: LoadError[] = []
  for (const e of raw.errors as Array<{ message?: unknown; snippet?: unknown; location?: { file?: unknown; line?: unknown; column?: unknown } }>) {
    const said = typeof e?.message === 'string' ? stripAnsi(e.message) : ''
    if (!said.trim()) continue
    const snippet = typeof e.snippet === 'string' ? stripAnsi(e.snippet).replace(/\s+$/, '') : ''
    const message = snippet.trim() ? `${said}\n\n${snippet}` : said
    const loc = e.location
    const file = typeof loc?.file === 'string' && loc.file ? runRelative(runDir, loc.file) : undefined
    errors.push({
      message,
      ...(file ? { file } : {}),
      ...(typeof loc?.line === 'number' ? { line: loc.line } : {}),
      ...(typeof loc?.column === 'number' ? { column: loc.column } : {}),
    })
  }
  return errors
}

/** A file as a line names it: relative to the run's folder when it is
 * inside it, with forward slashes; otherwise its name alone, so no other
 * folder of the server shows. */
function runRelative(runDir: string, file: string): string {
  const full = path.resolve(runDir, file)
  const rel = path.relative(runDir, full)
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/')
  return path.basename(full)
}
