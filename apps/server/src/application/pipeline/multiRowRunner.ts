/**
 * Multi-row execution — runs additional Playwright iterations for
 * test data rows beyond row 0. Each iteration writes only scripts
 * with data for that row index, substitutes values, and tags results.
 *
 * Tests that provide or require a label (ADR 0041) run their first row
 * only, for now. A later row pass writes only the tests with that many
 * rows, so a one-row prerequisite test would be gone from the folder and
 * the tests that need it would run without their data. They are left out
 * of later passes and each such row is recorded as skipped with a plain
 * reason. Running prerequisites again for each row was rejected for now:
 * it needs a rule for which row a prerequisite uses, and new-each-run
 * values kept per pass.
 */
import type { RunUserLease } from '@server/infrastructure/playwright/testUser.js'
import * as fs from 'fs'
import { randomUUID } from 'crypto'
import * as path from 'path'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { ensureProvenanceHeader } from '@server/domain/testScripts/provenanceHeader.js'
import { specFileFor, writeSpecIn } from '@server/domain/testScripts/index.js'
import { resolveRowLabels } from '@server/application/runs/runtimeDataResolver.js'
import { runPlaywright } from '@server/infrastructure/playwright/index.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import { providesState } from '@server/domain/testCases/caseRepository.js'
import type { TestRunRequest, TestRunProgress, TestResult } from '@server/types/index.js'
import { dataRowReportDir } from '@server/infrastructure/runArtifacts/index.js'
import type { BrowserConfig } from '@server/infrastructure/playwright/index.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'
import type { LogFn } from '@server/application/agents/types.js'
import { recordResult, summarizeResults } from './resultDedup.js'
import { parseLoadErrorsFromResultsJson } from './resultParser.js'
import { testStepParts } from './runLogLines.js'
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'
import { failedTestParts, logRunLine, type LoadError, runDoneParts, runStartedParts, setupEndedParts, setupStartedParts, testRanParts, testSkippedParts, testForResult } from './runLogLines.js'
import { finishPassCleanups, type RunCleanups } from './cleanupEvidence.js'
import { writeRunStepConfig, type SignInUse } from './runArtifacts.js'
import { cleanupPassKeyFromEnv } from '@server/infrastructure/playwright/cleanupOutcome.js'

/** Remove every spec file under `dir`, sub-folders included, except under
 * `_fixtures/` (setup steps, which every pass needs) and `_cases/` (saved
 * copies, which never run). */
function removeTestSpecs(dir: string): void {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== '_fixtures' && entry.name !== '_cases') removeTestSpecs(full)
    } else if (entry.name.endsWith('.spec.ts') || entry.name.endsWith('.spec.js')) {
      fs.unlinkSync(full)
    }
  }
}

/** Why a test linked to a prerequisite test has no result for a later row. */
export const CHAINED_ROW_SKIP_REASON = 'Prerequisite tests, and tests that need one, run only their first row for now.'

/** Why a test has a failed result for a later row that never ran. */
export const ROW_NOT_SET_UP_REASON = "OttoTester couldn't set this data row up, so this test didn't run for it."

/** The setup lines a pass that runs tests says: who it signs in as first,
 * then how each sign-in step ended. One set for every pass, so the first
 * pass and each later data row say them the same way. */
export interface SetupLines {
  signingInFirst: (uses: readonly SignInUse[]) => void
  ended: (result: TestResult) => void
}

export interface MultiRowContext {
  runId: string
  runDir: string
  /** The run's own system user, reserved at run start. Every launch in
   * the run starts as it. */
  runUser: RunUserLease
  request: TestRunRequest
  browserConfig: BrowserConfig
  progress: TestRunProgress
  variantId: string
  configFile: string
  mcpTestCases: TestCaseRow[]
  replayScriptIdByName: Map<string, string>
  isCancelled: () => boolean
  onProgress: (progress: TestRunProgress) => void
  /** Activity-log callback. Accepts the optional agent-tag override
   * so the orchestrator's wrapper can forward it. */
  log: LogFn
  /** Credential env vars to inject into the Playwright subprocess. Same
   * as the main runPlaywright invocation — multi-row passes re-run
   * the same tests, so they need the same auth env. */
  extraEnv?: Record<string, string>
  /** The run's record of its tests' cleanups. Each row's pass runs the
   * tests again, so its cleanups are kept beside every other pass's. */
  cleanups?: RunCleanups
  /** Called once each later row's pass is over, with that row's index
   * (counted from 0), for the console and network counts of the results
   * that pass saved. Its passing tests' traces are removed there, before
   * the run's files are uploaded, as the first row's are. */
  onRowPassFinished?: (dataRowIndex: number) => Promise<void>
  /** The run's setup lines (`SetupLines`). Without them, each row says its
   * own, with no time limit named. */
  setupLines?: SetupLines
  /** Called as each row's pass ends with what its report says didn't
   * compile or load (`parseLoadErrorsFromResultsJson`), so the run can say
   * it at once and count it when it decides how the run ended. A row's
   * report is its own, which the run's end never reads. */
  onLoadErrors?: (errors: LoadError[]) => void
}

/** One data row's report in a run that used every row of its Set: the
 * row, counted from 1, and how many of its tests failed. Row 1's report is
 * the run's own; each later row's is in `dataRowReportDir(row)`. */
export interface RowReport {
  row: number
  failed: number
}

/**
 * Run each later data row's pass. Each pass keeps its reports in the
 * row's own folder (`dataRowReportDir`) and saves its results apart from
 * the first row's, so every row keeps its own error, trace, screenshots,
 * videos and report.
 *
 * Returns each row whose report exists, row 1 included, with its failed
 * count, for the run's row picker. Empty when no later row ran, so a run
 * with one row, or none run past the first, shows no picker.
 */
export async function runMultiRowExecution(ctx: MultiRowContext): Promise<RowReport[]> {
  const { progress, log, onProgress } = ctx
  const setupLines: SetupLines = ctx.setupLines ?? {
    signingInFirst: (uses) => {
      for (const use of uses) logRunLine(log, 'info', setupStartedParts(use.role, use.tests))
    },
    ended: (result) => logRunLine(log, result.status === 'passed' ? 'info' : 'warn',
      setupEndedParts(result.name, result.status === 'passed', result.duration / 1000)),
  }
  // Before any later row runs, every result is the first row's.
  const firstRow: RowReport = { row: 1, failed: failedTests(progress.results) }
  const laterRows: RowReport[] = []

  // Load canonical scripts from Mongo (may include healed code from row 0)
  const canonicalScripts = ctx.mcpTestCases.length > 0
    ? await testScriptRepo.findByTestCaseIds(ctx.mcpTestCases.map(tc => tc._id))
    : await testScriptRepo.findByIds([...ctx.replayScriptIdByName.values()])

  // Resolve filenames
  const scriptTestCaseIds = canonicalScripts
    .map(s => s.testCaseId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  const testCasesForFiles = scriptTestCaseIds.length > 0
    ? await testCaseRepo.findByIds(scriptTestCaseIds)
    : []
  const fileByTestCaseId = new Map<string, string>()
  for (const tc of testCasesForFiles) {
    if (tc.file) fileByTestCaseId.set(tc._id, tc.file)
  }
  // Tests that provide a label, or link to a row that does, run only their
  // first row (see the header).
  const providerIds = new Set((await testCaseRepo.findProvidersForVariant(ctx.variantId)).map(p => p._id))
  const chained = new Set(testCasesForFiles
    .filter(tc => providesState(tc) || (tc.dependencies ?? []).some(id => providerIds.has(id)))
    .map(tc => tc._id))

  // N comes from each test's UNIFIED set (run →
  // binding → set), the same source `readData(rowIndex)` reads, NOT the
  // retired per-variant `TestData` collection. De-duped + resolved
  // concurrently so the loop's start isn't O(tests) latency-bound; the
  // loop bound is the widest set across the participating tests.
  const uniqueTestCaseIds = [...new Set(scriptTestCaseIds)]
  const rowCounts = new Map<string, number>()
  // Per-test row labels (class names), so each iteration's result
  // can be tagged `[shipping: express]` instead of `[row N]`. Resolve labels
  // ONCE per test and derive the row count from their length (labels.length
  // === set.rows.length), avoiding a second full resolution per test.
  const labelsByTestCaseId = new Map<string, (string | undefined)[]>()
  await Promise.all(
    uniqueTestCaseIds.map(async (tcId) => {
      const labels = await resolveRowLabels(ctx.runId, tcId)
      labelsByTestCaseId.set(tcId, labels)
      rowCounts.set(tcId, labels.length)
    }),
  )
  const maxRows = Math.max(1, ...rowCounts.values())
  const tagsByTestCaseId = new Map([...labelsByTestCaseId].map(([tcId, labels]) => [tcId, rowTags(labels)]))
  const rowTag = (tcId: string | undefined, rowIdx: number): string =>
    (tcId ? tagsByTestCaseId.get(tcId)?.[rowIdx] : undefined) ?? `row ${rowIdx + 1}`

  if (maxRows <= 1) return []

  log('debug', `All rows: up to ${maxRows} data rows, running ${maxRows - 1} additional iteration(s)`)

  for (let rowIdx = 1; rowIdx < maxRows; rowIdx++) {
    if (ctx.isCancelled()) break
    // These passes run tests, whatever step came before them. A fix round
    // leaves the phase at healing or verifying, and the live run card only
    // names a running test while the phase says the run step.
    progress.phase = 'executing'

    const withRow = canonicalScripts.filter(s =>
      s.testCaseId && (rowCounts.get(s.testCaseId) ?? 0) > rowIdx
    )
    const scriptsForRow = withRow.filter(s => !chained.has(s.testCaseId))
    // Each row's pass starts and ends with its own lines, whichever way it
    // goes: its end counts every test the row had, skipped ones included.
    const rowSaid = { row: rowIdx + 1, of: maxRows }
    // The row's tests that didn't run, and its sign-in steps: its end
    // counts them too, setup steps apart, as the run's counts do.
    const rowNotRun: TestResult[] = []
    const rowSetup: TestResult[] = []
    const sayRowDone = (ran: readonly TestResult[] = []): void =>
      logRunLine(log, 'info', runDoneParts(summarizeResults([...rowSetup, ...rowNotRun, ...ran]), rowSaid))
    // The row's first line, once: when its first test begins, after its
    // sign-in steps, or at once when none of its tests can run. The tests it
    // skips are said right after it.
    const skippedNames: string[] = []
    let rowStartSaid = false
    const sayRowStarted = (): void => {
      if (rowStartSaid) return
      rowStartSaid = true
      logRunLine(log, 'info', runStartedParts(withRow.length, rowSaid))
      for (const name of skippedNames) logRunLine(log, 'info', testSkippedParts('run', name, CHAINED_ROW_SKIP_REASON))
    }
    for (const s of withRow.filter(s => chained.has(s.testCaseId))) {
      const name = `${s.name} [${rowTag(s.testCaseId, rowIdx)}]`
      const skipped: TestResult = {
        id: randomUUID(), runId: ctx.runId, category: 'crud', name, status: 'skipped',
        steps: [], duration: 0, error: CHAINED_ROW_SKIP_REASON,
      }
      progress.results.push(skipped)
      rowNotRun.push(skipped)
      skippedNames.push(name)
    }
    if (scriptsForRow.length === 0) {
      sayRowStarted()
      sayRowDone()
      continue
    }

    // Clear existing spec files, write only participating scripts. Every
    // spec under tests/ goes, sub-folders included, so a test this pass
    // leaves out can't run again from a nested file. Setup steps under
    // `_fixtures/` and the saved copies under `_cases/` stay.
    removeTestSpecs(path.join(ctx.runDir, 'tests'))

    for (const script of scriptsForRow) {
      const filename = specFileFor(script.name, fileByTestCaseId.get(script.testCaseId))
      // Written without following a link: the run's test code has already
      // run in this folder by now.
      writeSpecIn(ctx.runDir, filename, script.name, ensureProvenanceHeader(script.scriptCode, script.testCaseId))
    }

    // The config for the specs this row left in the folder, so the pass
    // signs in only for them. Without it the row doesn't run: the last
    // config was written for other specs. Its tests count as failed, so a
    // row that never ran can't read as a run that passed.
    try {
      const { signsInFor } = await writeRunStepConfig(ctx.runDir, ctx.request, ctx.browserConfig, { log: (level, msg, ...rest) => log(level, msg, ...rest) })
      setupLines.signingInFirst(signsInFor)
    } catch (err) {
      sayRowStarted()
      log('debug', `Couldn't work out who data row ${rowIdx + 1} signs in as`, String(err instanceof Error ? err.message : String(err)))
      logRunLine(log, 'error', { stage: 'run', result: 'error', said: [`couldn't work out who data row ${rowIdx + 1} signs in as, so it didn't run`] })
      for (const s of scriptsForRow) {
        const name = `${s.name} [${rowTag(s.testCaseId, rowIdx)}]`
        const notSetUp: TestResult = {
          id: randomUUID(), runId: ctx.runId, category: 'crud', name, status: 'failed',
          steps: [], duration: 0, error: ROW_NOT_SET_UP_REASON,
        }
        recordResult(progress.results, notSetUp)
        rowNotRun.push(notSetUp)
        logRunLine(log, 'warn', { stage: 'run', result: 'failed', test: name, said: [ROW_NOT_SET_UP_REASON.trim().replace(/\.$/, '')] })
      }
      progress.summary = summarizeResults(progress.results)
      sayRowDone()
      onProgress(progress)
      continue
    }

    // Map a completed result back to its test so we can tag it with
    // the row's class label. Keyed on the raw test name (matched BEFORE we
    // append the tag). Reporting IDENTITY still lives in the row index / ID;
    // the label is display metadata only.
    const testCaseIdByName = new Map(scriptsForRow.map((s) => [s.name, s.testCaseId]))
    // Each row's pass keeps its own cleanup evidence: the passes share one
    // pass name, so the row tells them apart.
    const rowEnv = { ...(ctx.extraEnv ?? {}), OTTOTESTER_DATA_ROW_INDEX: String(rowIdx) }
    const rowPassKey = cleanupPassKeyFromEnv(rowEnv)
    // This pass's own outcome of each test, the last attempt's, for the
    // row's failed count. Sign-in helpers aren't counted, as on the Runs
    // page.
    const rowOutcomes = new Map<string, TestResult>()

    // No spec rewrite: the script reads its row at
    // runtime via `readData('<testCaseId>')`, and the per-iteration
    // `OTTOTESTER_DATA_ROW_INDEX` (set on the Playwright env below)
    // selects row `rowIdx`, untouched (no consumption). The legacy
    // `substituteTestData` literal-rewrite is gone. File cells are
    // materialized at `readData` time by the runtime data resolver for
    // the pinned row — the legacy pre-pass `materializeStaticRunFiles`
    // (which read the retired embedded shared-set rows) was removed with
    // the embedded test-data model.

    await runPlaywright({
      runDir: ctx.runDir,
      runUser: ctx.runUser,
      request: ctx.request,
      browserConfig: ctx.browserConfig,
      totalTests: scriptsForRow.length,
      runId: ctx.runId,
      configFile: ctx.configFile,
      // The row's own report folder, so its trace, screenshots, videos
      // and report don't replace another row's. Its results are still
      // saved, apart from the first row's.
      reportDir: dataRowReportDir(rowIdx + 1),
      // Pin this iteration's row so the spec's
      // readData('<testCaseId>') returns row `rowIdx`, no claim, no
      // status change. Merged over the credential env the run needs.
      extraEnv: rowEnv,
      cleanupTests: ctx.cleanups?.expectedCount,
      onTestComplete: (result) => {
        // Tag by the row's class label when present, else fall back to
        // `[row N]`. Sanitize + truncate so a long or multiline operator
        // label can't break the report line.
        const tcId = testCaseIdByName.get(result.name)
        const title = result.name
        if (!result.setupStep) rowOutcomes.set(title, result)
        else rowSetup.push(result)
        result.name = `${result.name} [${rowTag(tcId, rowIdx)}]`
        recordResult(progress.results, ctx.cleanups ? ctx.cleanups.arrived(rowPassKey, result, title) : result)
        // Recounted as each result lands, so the live counts are current
        // rather than catching up after the last row.
        progress.summary = summarizeResults(progress.results)
        // A sign-in step says its setup line, as in the run's first pass.
        // Which plan step failed and why, in fixed words.
        // The plan is found by the result's own spec, then its title.
        const test = testForResult({ name: title, file: result.file }, testCasesForFiles, {
          replayScriptIdByName: ctx.replayScriptIdByName, testNameToId: testCaseIdByName, runDir: ctx.runDir,
        })
        const failedLine = failedTestParts('run', result, test?.mcpSteps ?? undefined)
        // A sign-in step says its setup line, as in the run's first pass.
        // A pass, and a failure with no step the code can name, get their
        // own line.
        if (result.setupStep) setupLines.ended(result)
        else if (failedLine) logRunLine(log, 'warn', failedLine)
        else if (result.status === 'skipped') logRunLine(log, 'info', testSkippedParts('run', result.name, "it didn't run"))
        else logRunLine(log, result.status === 'passed' ? 'info' : 'warn', testRanParts('run', result.name, result.status === 'passed', result.duration / 1000, result.error))
        onProgress(progress)
      },
      // Each test step as it ends, named and tagged with the row as the
      // test's own line is. A sign-in helper's steps stay out.
      onStepComplete: (step) => {
        if (step.setupStep) return
        const tcId = testCaseIdByName.get(step.testTitle)
        const test = testForResult({ name: step.testTitle, file: step.file }, testCasesForFiles, {
          replayScriptIdByName: ctx.replayScriptIdByName, testNameToId: testCaseIdByName, runDir: ctx.runDir,
        })
        logRunLine(log, step.passed ? 'info' : 'warn', testStepParts('run', `${step.testTitle} [${rowTag(tcId, rowIdx)}]`, step, test?.mcpSteps ?? undefined))
        onProgress(progress)
      },
      // Counted within this row's pass, like the run step it stands in for.
      onTestBegin: (test) => {
        sayRowStarted()
        progress.currentTest = { ...test, activity: 'running' }
        onProgress(progress)
      },
      onStderr: (line) => log('debug', `Playwright stderr: ${line}`),
    })
    // What this row's report says didn't compile or load, read as the pass
    // ends, so a file that broke after the first row is still reported.
    const rowLoadErrors = parseLoadErrorsFromResultsJson(ctx.runDir, path.join(runOutputDir(ctx.runDir), dataRowReportDir(rowIdx + 1), 'results.json'))
    if (rowLoadErrors.length > 0) ctx.onLoadErrors?.(rowLoadErrors)
    // Cleared after every pass, so the next one does not open on this
    // pass's last test while its sign-in helpers run.
    progress.currentTest = undefined
    sayRowStarted()
    await finishPassCleanups(ctx.cleanups, progress.results, ctx.runDir, ctx.runId, rowPassKey,
      { runUser: ctx.runUser, request: ctx.request, browserConfig: ctx.browserConfig, configFile: ctx.configFile, env: rowEnv }, log,
      title => `${title} [${rowTag(testCaseIdByName.get(title), rowIdx)}]`)
    // The row's own counts: this pass's last try of each test.
    sayRowDone([...rowOutcomes.values()])
    laterRows.push({ row: rowIdx + 1, failed: failedTests([...rowOutcomes.values()]) })
    await ctx.onRowPassFinished?.(rowIdx)
    onProgress(progress)
  }

  // Restore all scripts for post-processing
  for (const script of canonicalScripts) {
    const filename = specFileFor(script.name, fileByTestCaseId.get(script.testCaseId))
    writeSpecIn(ctx.runDir, filename, script.name, ensureProvenanceHeader(script.scriptCode, script.testCaseId))
  }

  progress.summary = summarizeResults(progress.results)
  onProgress(progress)
  return laterRows.length > 0 ? [firstRow, ...laterRows] : []
}

/**
 * The `[tag]` each later row's result carries on the Runs page, by row
 * index: the row's class label, cleaned, or `row N` (N counted from 1).
 * Brackets and control characters are removed (they'd break the `[tag]`
 * framing), whitespace collapsed, and the label cut to 60 characters.
 *
 * A row's line must be its own: the run's results keep one entry per
 * name, so two rows with one tag would lose one row's error. A tag that
 * two later rows of the test would share gets its row number added
 * (`Shipping: express, row 3`); every other row keeps its label alone.
 * The first row's result has no tag. Pure.
 */
export function rowTags(labels: readonly (string | undefined)[]): string[] {
  const base = labels.map((label, i) => {
    const cleaned = label ? label.replace(/\s+/g, ' ').replace(/[[\]\x00-\x1f]/g, '').trim().slice(0, 60) : ''
    return cleaned || `row ${i + 1}`
  })
  const uses = new Map<string, number>()
  for (const tag of base.slice(1)) uses.set(tag, (uses.get(tag) ?? 0) + 1)
  return base.map((tag, i) => (i > 0 && (uses.get(tag) ?? 0) > 1 ? `${tag}, row ${i + 1}` : tag))
}

/** How many of these results are failed tests, sign-in helpers left out. */
function failedTests(results: readonly TestResult[]): number {
  return results.filter(r => !r.setupStep && r.status === 'failed').length
}
