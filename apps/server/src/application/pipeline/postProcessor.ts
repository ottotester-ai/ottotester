/**
 * Post-processor — reads Playwright's results.json after test execution,
 * flattens nested suites, maps statuses, extracts steps/errors/screenshots,
 * infers test categories, and writes a results.csv summary.
 */
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'
import { PARSED_FILE_LIMIT_BYTES, readFileUnder, writeFileInFolder } from '@server/infrastructure/pathSafety.js'
import * as fs from 'fs'
import * as path from 'path'
import { v4 as uuid } from 'uuid'
import type { TestResult, TestStep } from '@server/types/index.js'
import type { CopyRef } from '@server/db/models/plannedDataField.js'
import { readSignInRouteDisposition } from '@server/infrastructure/playwright/signInRouteDisposition.js'
import { failuresBefore, notStartedMessage, type FailedRun } from '@server/infrastructure/playwright/copyOutcomes.js'
import { readProjectDependencies } from '@server/infrastructure/playwright/executor.js'
import { isSetupTestFile } from '@server/infrastructure/playwright/fixtureFilter.js'
import { copyOfProjectMetadata, isSignInProjectMetadata } from '@server/infrastructure/playwright/configGenerator.js'
import { resultKeyOf } from '@server/infrastructure/playwright/resultKey.js'
import { stripAnsi } from './ansi.js'
import { hasCopyOutcome, recordResult } from './resultDedup.js'

export interface PostProcessResult {
  results: TestResult[]
  summary: {
    total: number
    passed: number
    failed: number
    skipped: number
  }
}

// Convert an absolute attachment path to a URL served by the artifacts endpoint.
// Playwright writes paths as Docker-absolute (/app/tmp/runs/<runId>/test-results/...)
// or host-absolute. We anchor on the runId to extract the relative path within the
// run directory, then serve it via the artifacts endpoint which maps to the run dir.
function toArtifactUrl(runId: string, _runDir: string, absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/')
  const runIdIdx = normalized.indexOf(runId)
  if (runIdIdx !== -1) {
    const relativePath = normalized.slice(runIdIdx + runId.length)
    return `/api/runs/${runId}/artifacts${relativePath}`
  }
  return `/api/runs/${runId}/artifacts/${path.basename(absPath)}`
}

/** Each project's own copy of a chain (ADR 0041), by project name, from
 * the report's config: the copy and test name its metadata names
 * (`copyOfProjectMetadata`), and its place in the project list. A project
 * with no copy is left out. The one reader of results.json's copies, for
 * post-processing, the run's outcomes and the healer's failures. */
export function copiesByProject(raw: any): Map<string, CopyRef & { order: number }> {
  const out = new Map<string, CopyRef & { order: number }>()
  const projects: any[] = raw?.config?.projects ?? []
  projects.forEach((p, order) => {
    const copy = copyOfProjectMetadata(p?.metadata)
    if (copy) out.set(p.name, { ...copy, order })
  })
  return out
}

/**
 * What each run in a pass was waiting for, by project, through the one
 * rule (`failuresBefore`): the tests that failed up its project's chain,
 * from the project list the streaming reporter saved and the report's own
 * failures, each with the copy it failed in. The stored result reads the
 * same graph at the end of the same pass, so both name the same tests.
 * `projectListRead` is false when the saved list is missing, so nothing is
 * named and the caller can say so.
 */
function waitedForIn(raw: any, runDir: string): { waitedFor: (projectName: string) => FailedRun[]; projectListRead: boolean } {
  const dependsOn = readProjectDependencies(runDir)
  const copies = copiesByProject(raw)
  const projects: any[] = raw?.config?.projects ?? []
  const signIns = new Set(projects.filter(p => isSignInProjectMetadata(p?.metadata)).map(p => p.name))
  const failedIn = new Map<string, FailedRun[]>()
  for (const spec of flattenSuites(raw?.suites || [])) {
    for (const t of spec.tests || []) {
      const last = t.results?.[t.results.length - 1]
      if (!last || mapStatus(last.status) !== 'failed') continue
      const copy = copies.get(t.projectName)
      failedIn.set(t.projectName, [...(failedIn.get(t.projectName) ?? []), { title: spec.title, ...(copy ? { copy: copy.copy, copyFor: copy.copyFor } : {}) }])
    }
  }
  return {
    waitedFor: project => failuresBefore(project, p => dependsOn?.get(p), p => failedIn.get(p), p => signIns.has(p)),
    projectListRead: dependsOn !== undefined,
  }
}

/** One test's key in a report, by file and title (`resultKeyOf`, with the
 * file as the report gives it). */
export function copyTestKey(file: string | undefined, title: string): string {
  return resultKeyOf(file ?? '', title)
}

/** The tests that ran in an own copy of a chain (ADR 0041), by
 * `copyTestKey`. Playwright's report lists each project's run of a test as
 * its own entry, so a test's copies are found across entries, never inside
 * one. The one rule for which tests the report readers treat as copied. */
export function testsWithCopies(raw: any, copies: ReadonlyMap<string, CopyRef> = copiesByProject(raw)): Set<string> {
  const out = new Set<string>()
  for (const spec of flattenSuites(raw?.suites || [])) {
    if ((spec.tests || []).some((t: any) => copies.has(t.projectName))) out.add(copyTestKey(spec.file, spec.title))
  }
  return out
}

export function postProcess(runDir: string, runId: string): PostProcessResult {
  const resultsPath = path.join(runOutputDir(runDir), 'results.json')
  const results: TestResult[] = []

  if (fs.existsSync(resultsPath)) {
    const raw = JSON.parse(readFileUnder(runOutputDir(runDir), resultsPath, PARSED_FILE_LIMIT_BYTES, 'utf-8'))
    const suites = flattenSuites(raw.suites || [])
    const copies = copiesByProject(raw)
    const withCopies = testsWithCopies(raw, copies)
    const { waitedFor } = waitedForIn(raw, runDir)

    for (const spec of suites) {
      // A test that ran in an own copy of a chain (ADR 0041) is recorded
      // once, with each copy's outcome inside it; one that didn't is
      // recorded exactly as before.
      const inCopies = withCopies.has(copyTestKey(spec.file, spec.title))
      // spec.title is the test name; spec.tests contains execution results
      for (const test of spec.tests || []) {
        // Title lives on the spec, not the test execution object
        const testName = spec.title || test.title || 'Unnamed test'

        const lastResult = test.results?.[test.results.length - 1]
        const copy = copies.get(test.projectName)
        // A copy that never started counts as skipped, naming the copy.
        const status = inCopies && !lastResult ? 'skipped' : mapStatus(lastResult?.status)

        const steps: TestStep[] = (lastResult?.steps || []).map((s: any) => ({
          id: uuid(),
          name: s.title || s.category || 'step',
          status: s.error ? 'failed' : 'passed',
          duration: s.duration,
          error: s.error?.message ? stripAnsi(s.error.message) : undefined,
        }))

        // Extract screenshot URL from attachments
        const attachments: any[] = lastResult?.attachments || []
        const screenshotAttachment = attachments.find((a: any) => a.name === 'screenshot' && a.path)
        const screenshotUrl = screenshotAttachment
          ? toArtifactUrl(runId, runDir, screenshotAttachment.path)
          : undefined

        const result: TestResult = {
          id: uuid(),
          runId,
          category: inferCategory(testName),
          name: testName,
          status,
          steps,
          duration: lastResult?.duration || 0,
          error: lastResult?.error?.message ? stripAnsi(lastResult.error.message) : undefined,
          screenshot: screenshotUrl,
          signInRouteDisposition: readSignInRouteDisposition(attachments, runOutputDir(runDir)),
          // The spec, so a reader can find the failing test from its
          // header rather than by name. Playwright reports it from the
          // run's `tests/` folder, as `parseFailuresFromResultsJson` reads it.
          ...(spec.file ? { file: path.join(runDir, 'tests', spec.file) } : {}),
        }
        if (inCopies) {
          if (copy) Object.assign(result, copy)
          if (lastResult?.status === 'timedOut') result.timedOut = true
          if (lastResult?.status === 'interrupted') result.interrupted = true
          if (!lastResult) result.error = notStartedMessage(copy ?? {}, testName, waitedFor(test.projectName))
        }
        recordResult(results, result)
      }
    }
  }

  const summary = {
    total: results.length,
    passed: results.filter((r) => r.status === 'passed').length,
    failed: results.filter((r) => r.status === 'failed').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
  }

  // Write CSV summary
  writeCsv(runDir, results)

  return { results, summary }
}

function flattenSuites(suites: any[]): any[] {
  const specs: any[] = []
  for (const suite of suites) {
    if (suite.specs?.length) {
      for (const spec of suite.specs) {
        specs.push({ ...spec, title: spec.title, parentTitle: suite.title })
      }
    }
    if (suite.suites?.length) {
      specs.push(...flattenSuites(suite.suites))
    }
  }
  return specs
}

function mapStatus(status?: string): 'passed' | 'failed' | 'skipped' | 'pending' {
  switch (status) {
    case 'passed':
    case 'expected':
      return 'passed'
    case 'failed':
    case 'unexpected':
    case 'timedOut':
    // Interrupted is a failure, as the live reporter and flaky-test
    // reporting already read it, not a test still waiting to run.
    case 'interrupted':
      return 'failed'
    case 'skipped':
      return 'skipped'
    default:
      return 'pending'
  }
}

function inferCategory(title: string): 'crud' | 'search' {
  const lower = title.toLowerCase()
  if (lower.includes('search') || lower.includes('filter') || lower.includes('sort')) {
    return 'search'
  }
  return 'crud'
}

function writeCsv(runDir: string, results: TestResult[]): void {
  const header = 'name,category,status,duration_ms,error'
  const rows = results.map((r) => {
    const error = (r.error || '').replace(/"/g, '""')
    return `"${r.name}","${r.category}","${r.status}",${r.duration},"${error}"`
  })

  writeFileInFolder(runDir, 'results.csv', [header, ...rows].join('\n'))
}

/** A test Playwright never started: its project depends on one that
 * failed, so results.json lists it with no attempts. The live reporters
 * never hear of it, since nothing ran. `copy` is the own copy of a chain
 * it was to run in (ADR 0041), absent for the shared run. */
export interface NotRunTest extends Partial<CopyRef> {
  name: string
  /** Its spec file, absolute, as every result in the run carries it
   * (`parseResultsJson`), so a not-started copy is one test with the
   * results the reporter streamed for it (`recordResult` keys by file). */
  file?: string
  /** The tests that failed up its project's chain (`failuresBefore`). */
  blockedBy: FailedRun[]
  /** It runs in own copies (ADR 0041), so its reason names the copy. */
  inCopies?: boolean
  /** The copy's project's place in the project list. */
  order?: number
  /** An older data setup step under `_fixtures/` in a copied chain, kept
   * apart from tests as the live results keep it. Marked only for a test
   * with copies; one with none is left as before. */
  setupStep?: boolean
}

/**
 * Finish a pass's results for the tests that ran in an own copy of a chain
 * (ADR 0041). A copy whose project depends on one that failed never
 * starts, so no reporter hears of it, and its test would read as passed
 * from the copies that did run. Every such copy in results.json is added
 * as skipped, naming the copy and what it waited for, before anything
 * reads the pass: the heal check that decides whether a heal worked, and
 * the run's own counts. A test with no copies is left as it is, as before.
 */
export function recordNotStartedCopies(results: TestResult[], runDir: string, runId: string, resultsPath?: string): void {
  const { notRun } = readRunOutcomes(runDir, resultsPath)
  const keyOf = (t: { file?: string; name: string }) => resultKeyOf(t.file ?? '', t.name)
  const withCopies = new Set([...notRun.filter(n => n.copy).map(keyOf), ...results.filter(r => r.copies).map(keyOf)])
  for (const n of notRun) {
    if (!withCopies.has(keyOf(n)) || hasCopyOutcome(results, n, n.copy, n.setupStep)) continue
    const { blockedBy, inCopies: _inCopies, ...test } = n
    recordResult(results, {
      ...test, id: uuid(), runId, category: inferCategory(n.name), status: 'skipped', steps: [], duration: 0,
      error: notStartedMessage(test, n.name, blockedBy),
      notStarted: true,
    })
  }
}

/** The tests in results.json that never started, each with what it was
 * waiting for (`waitedForIn`), and whether the saved project list was
 * there to tell. `resultsPath` is a narrowed check's own results.json. */
export function readRunOutcomes(runDir: string, resultsPath = path.join(runOutputDir(runDir), 'results.json')): { notRun: NotRunTest[]; projectListRead: boolean } {
  const notRun: NotRunTest[] = []
  if (!fs.existsSync(resultsPath)) return { notRun, projectListRead: true }
  let raw: any
  try { raw = JSON.parse(readFileUnder(runOutputDir(runDir), resultsPath, PARSED_FILE_LIMIT_BYTES, 'utf-8')) } catch { return { notRun, projectListRead: true } }
  const copies = copiesByProject(raw)
  const withCopies = testsWithCopies(raw, copies)
  const { waitedFor, projectListRead } = waitedForIn(raw, runDir)
  for (const spec of flattenSuites(raw.suites || [])) {
    const name: string = spec.title || 'Unnamed test'
    const inCopies = withCopies.has(copyTestKey(spec.file, spec.title))
    const setupStep = inCopies && Boolean(spec.file) && isSetupTestFile(path.join(runDir, 'tests', spec.file), runDir)
    for (const test of spec.tests || []) {
      const attempts: any[] = test.results || []
      const copy = copies.get(test.projectName)
      if (attempts.length > 0) continue
      notRun.push({
        name, ...(spec.file ? { file: path.join(runDir, 'tests', spec.file) } : {}), ...copy, ...(setupStep ? { setupStep } : {}), ...(inCopies ? { inCopies } : {}),
        blockedBy: waitedFor(test.projectName),
      })
    }
  }
  return { notRun, projectListRead }
}

/**
 * The tests that never started because a prerequisite test or setup step
 * they need failed, each with the plain reason the run shows (ADR 0041),
 * by the one rule both stores use: `readRunOutcomes` gives each the tests
 * that failed up its chain (`failuresBefore`), and `notStartedMessage`
 * words it. A test two links down names the test that actually failed, not
 * the one in between that was skipped too. A test with nothing failed
 * up its chain is left out: it did not run for another reason, such as a
 * failed sign-in, which the run already reports its own way. A test in own
 * copies names the copy it was to run in.
 */
export function skippedByPrerequisite(
  notRun: readonly NotRunTest[],
): Array<Omit<NotRunTest, 'blockedBy' | 'inCopies'> & { category: 'crud' | 'search'; reason: string }> {
  return notRun.filter(t => t.blockedBy.length > 0).map(({ blockedBy, inCopies, ...test }) => ({
    ...test,
    category: inferCategory(test.name),
    reason: notStartedMessage(inCopies ? test : undefined, test.name, blockedBy),
  }))
}
