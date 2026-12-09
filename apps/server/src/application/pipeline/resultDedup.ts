/**
 * Run-results deduplication.
 *
 * The root-cause fix lives in configGenerator.ts: the Playwright
 * config now ignores tests/_cases/ so the canonical TestScript
 * serialization is not double-executed alongside the runtime-emitted
 * tests/<name>.spec.ts file. Without that fix, every test was running
 * twice and producing two `progress.results[]` entries.
 *
 * This module is the LAST-LINE GUARD at the persistence boundary.
 * If a future code path or runtime regression re-introduces
 * duplicates, dedupeAndWarn will keep the persisted record clean AND
 * log a warning so the regression is visible — so the dedupe doesn't
 * silently mask bugs. Latest wins because heal-verify outcomes
 * supersede initial-execute outcomes.
 *
 * Own copies of a chain (ADR 0041) are the one case where a test rightly
 * runs more than once in a pass: a prerequisite test in the shared chain
 * and again in each test's own copy. Those stay one entry per test, with
 * the latest outcome of each copy inside it (`copies`) and the entry's
 * status, duration and error taken from the copy that speaks for it, by
 * the rule in `infrastructure/playwright/copyOutcomes.ts`. `recordResult`
 * keeps the run's results that way as they arrive, and the dedupe below
 * merges by the same rule, so every reader counts each test once.
 */
import {
  failedInCopyMessage,
  inProjectOrder,
  isFailingCopyStatus,
  representativeCopy,
  simpleStatus,
} from '@server/infrastructure/playwright/copyOutcomes.js'
import { resultKeyOf } from '@server/infrastructure/playwright/resultKey.js'
import type { TestExecutionStatus } from '@server/db/models/TestExecution.js'
import type { TestCopyOutcome } from '@server/types/index.js'

interface ResultLike {
  name: string
  /** The spec file Playwright ran it from, absolute. */
  file?: string
  status: 'passed' | 'failed' | 'skipped' | string
  /** A sign-in or data setup step, as the runner marked it. Absent counts
   * as a test. */
  setupStep?: boolean
  duration?: number
  error?: string
  steps?: unknown[]
  screenshot?: string
  timedOut?: boolean
  interrupted?: boolean
  notStarted?: boolean
  /** The own copy this one execution ran in, as it arrives, and where its
   * project sorts. */
  copy?: string
  copyFor?: string
  order?: number
  /** Each copy's outcome, on a test that ran in an own copy. */
  copies?: TestCopyOutcome[]
}

/** What two results must share to be one result: the spec file and title
 * (`resultKeyOf`, with the file as the result carries it, absolute), and
 * whether it is a setup step. Two tests with one title in two files stay
 * apart, and so do a setup step and
 * a person's test with the same title, so no test is folded into another
 * and lost from the counts. A result with no file is keyed by its title
 * alone, as every result once was. */
function resultKey(r: Pick<ResultLike, 'name' | 'file' | 'setupStep'>): string {
  return `${r.setupStep ? 'setup' : 'test'}:${resultKeyOf(r.file ?? '', r.name)}`
}

interface SummaryLike {
  total: number
  passed: number
  failed: number
  skipped: number
}

/** Whether a result belongs to an own copy of a chain, as one execution
 * (`copy`) or as a test's merged entry (`copies`). */
function isCopyResult(r: ResultLike): boolean {
  return Boolean(r.copy || r.copies)
}

/** One execution's outcome, with the detail its simple status folds away
 * and its own evidence. A result that never ran reads as skipped. */
function outcomeOf(r: ResultLike): TestCopyOutcome {
  const status: TestExecutionStatus = r.status === 'passed' ? 'passed'
    : r.status === 'failed' ? (r.timedOut ? 'timedOut' : r.interrupted ? 'interrupted' : 'failed')
      : 'skipped'
  return {
    ...(r.copy ? { copy: r.copy, copyFor: r.copyFor, order: r.order } : {}),
    status,
    duration: r.duration ?? 0,
    ...(r.error ? { error: r.error } : {}),
    ...(r.steps && r.steps.length > 0 ? { steps: r.steps as TestCopyOutcome['steps'] } : {}),
    ...(r.screenshot ? { screenshot: r.screenshot } : {}),
    ...(r.notStarted ? { notStarted: true } : {}),
  }
}

/** A result's copy outcomes: the merged list, or its one execution. */
function outcomesOf(r: ResultLike): TestCopyOutcome[] {
  return r.copies ?? [outcomeOf(r)]
}

/** `base` as a test's one entry over `outcomes`: the copies in project
 * order, and the status, duration, error, steps and screenshot of the copy
 * that speaks for them, so its evidence matches its error whichever copy
 * arrived first. A failure's error names its copy, as the stored execution
 * does ("In the copy for ...: "); a skip's reason already names it. Keeps
 * `base`'s identity (id, name, file). */
function withCopies<T extends ResultLike>(base: T, outcomes: TestCopyOutcome[]): T {
  const copies = inProjectOrder(outcomes)
  const rep = representativeCopy(copies)!
  const {
    copy: _copy, copyFor: _copyFor, order: _order, error: _error, timedOut: _timedOut, interrupted: _interrupted,
    steps: _steps, screenshot: _screenshot, notStarted: _notStarted, ...rest
  } = base
  const error = rep.error && isFailingCopyStatus(rep.status) ? failedInCopyMessage(rep, base.name, rep.error) : rep.error
  return {
    ...rest,
    status: simpleStatus(rep.status),
    duration: rep.duration,
    steps: rep.steps ?? [],
    ...(rep.screenshot ? { screenshot: rep.screenshot } : {}),
    ...(error ? { error } : {}),
    ...(rep.status === 'timedOut' ? { timedOut: true } : {}),
    ...(rep.status === 'interrupted' ? { interrupted: true } : {}),
    copies,
  } as T
}

/** `later` merged into `earlier`: each copy's latest outcome wins. */
function mergeCopies<T extends ResultLike>(earlier: T, later: T): T {
  const byCopy = new Map<string, TestCopyOutcome>()
  for (const o of [...outcomesOf(earlier), ...outcomesOf(later)]) byCopy.set(o.copy ?? '', o)
  return withCopies(earlier, [...byCopy.values()])
}

/**
 * Add one result to the run's results as it arrives. A result with no own
 * copy, for a test with none, is added as before, a repeat included, so
 * the dedupe can still warn about a test that ran twice. A result from an
 * own copy, or for a test that has one, is merged into that test's one
 * entry (ADR 0041), so the live counts read each test once.
 */
export function recordResult<T extends ResultLike>(results: T[], result: T): void {
  const at = results.findIndex(r => resultKey(r) === resultKey(result))
  if (at >= 0 && (isCopyResult(result) || isCopyResult(results[at]!))) {
    results[at] = mergeCopies(results[at]!, result)
    return
  }
  results.push(isCopyResult(result) ? withCopies(result, outcomesOf(result)) : result)
}

/** Whether the run's results already hold an outcome for this test, by its
 * file and title, in this copy (`copy` absent for the shared run), a setup
 * step looked up apart from a test of the same title. A test with no
 * copies has one outcome, the shared run's. A copy recorded only as never
 * started (`notStarted`) doesn't count, so a reason naming the failed test
 * can still replace it. */
export function hasCopyOutcome(
  results: readonly ResultLike[],
  test: { name: string; file?: string },
  copy?: string,
  setupStep = false,
): boolean {
  const key = resultKey({ ...test, setupStep })
  const entry = results.find(r => resultKey(r) === key)
  if (!entry) return false
  return entry.copies ? entry.copies.some(c => c.copy === copy && !c.notStarted) : copy === undefined
}


/**
 * Dedupe results by spec file and title, keeping a setup step apart from a
 * test of the same title (`resultKey`). The *latest* entry's value wins (so a
 * heal-verify "passed" replaces the original-execute "failed" for the
 * same test), but the *position* in the output array follows the
 * first-seen entry — `Map.set()` preserves insertion order even on
 * overwrite. This is the right contract for display: tests appear
 * in their original execution order with their current status.
 *
 * A test that ran in an own copy of a chain merges instead, keeping each
 * copy's latest outcome (see the header), so it is still one entry.
 *
 * Pure: does not mutate the input.
 */
export function dedupeResultsByName<T extends ResultLike>(results: T[]): T[] {
  const out: T[] = []
  const at = new Map<string, number>()
  for (const r of results) {
    const i = at.get(resultKey(r))
    if (i === undefined) {
      at.set(resultKey(r), out.length)
      out.push(r.copy && !r.copies ? withCopies(r, outcomesOf(r)) : r)
    } else {
      out[i] = isCopyResult(r) || isCopyResult(out[i]!) ? mergeCopies(out[i]!, r) : r
    }
  }
  return out
}

/**
 * Dedupe AND surface duplicates as a warning so the boundary doesn't
 * silently mask regressions. Returns the deduped array; if duplicates
 * were collapsed, calls `onDuplicate` with the names that appeared
 * more than once. The configGenerator.ts root-cause fix should mean
 * `onDuplicate` is never called in normal operation; if it fires,
 * something upstream is producing duplicates again.
 */
export function dedupeAndWarn<T extends ResultLike>(
  results: T[],
  onDuplicate?: (duplicateNames: string[]) => void,
): T[] {
  const counts = new Map<string, { name: string; n: number }>()
  for (const r of results) {
    // A test's own copies run it more than once on purpose (ADR 0041).
    if (isCopyResult(r)) continue
    const key = resultKey(r)
    counts.set(key, { name: r.name, n: (counts.get(key)?.n ?? 0) + 1 })
  }
  const duplicates = Array.from(counts.values()).filter(c => c.n > 1).map(c => c.name)
  if (duplicates.length > 0 && onDuplicate) onDuplicate(duplicates)
  return dedupeResultsByName(results)
}

/**
 * The run's summary from its results: the one builder for it, used while
 * the run goes and when it is saved.
 *
 * `total/passed/failed/skipped` count tests only. A setup step (a sign-in
 * helper or data setup step, as the runner marked it with
 * `isSetupTestFile`) is left out of them, so the counts match the tests a
 * person picked. A failed setup step is counted apart in `setupFailed`,
 * present only when above 0: the tests that needed it are skipped, and
 * without this count a run whose sign-in failed would read as 0 failed.
 * `runSummaryHasFailure` reads both.
 *
 * The optional `generationFailed` count (AI-mode runs track planned cases
 * that the generator never produced a spec for) is
 * preserved when passed in via `priorSummary` — the dedupe path would
 * otherwise silently drop it because it isn't represented in `results[]`.
 */
export function summarizeResults<T extends ResultLike>(
  results: T[],
  priorSummary?: { generationFailed?: number },
): SummaryLike & { generationFailed?: number; setupFailed?: number } {
  let total = 0
  let passed = 0
  let failed = 0
  let skipped = 0
  let setupFailed = 0
  for (const r of results) {
    if (r.setupStep) {
      if (r.status === 'failed') setupFailed++
      continue
    }
    total++
    if (r.status === 'passed') passed++
    else if (r.status === 'failed') failed++
    else if (r.status === 'skipped') skipped++
  }
  const counters: SummaryLike & { generationFailed?: number; setupFailed?: number } = { total, passed, failed, skipped }
  if (setupFailed > 0) counters.setupFailed = setupFailed
  if (typeof priorSummary?.generationFailed === 'number' && priorSummary.generationFailed > 0) {
    counters.generationFailed = priorSummary.generationFailed
  }
  return counters
}

/**
 * The counts a run's results add up to, as its save counts them: the
 * results with repeats dropped (`dedupeAndWarn` at each save), then
 * `summarizeResults`. A run log line that says counts reads them here, so
 * it never says other counts than the run keeps.
 */
export function savedCounts<T extends ResultLike>(
  results: T[],
  priorSummary?: { generationFailed?: number },
): ReturnType<typeof summarizeResults> {
  return summarizeResults(dedupeResultsByName(results), priorSummary)
}
