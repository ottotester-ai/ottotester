/**
 * The bake-off loop. Builds the job matrix (tests × models ×
 * repeats), runs jobs under a concurrency cap, and per job launches a run
 * and polls until it's terminal — appending each result to results.csv as
 * it lands. Honors the hard caps (maxTotalRuns is applied by the caller
 * when filtering; maxSpendCents stops launching once cumulative spend
 * reaches it). Every external (the API client, the clock) is injectable so
 * the loop is unit-testable without a server or real delays.
 */
import { appendRow } from './csv.js'
import type { BakeoffClient } from './client.js'
import type { BakeoffConfig, Job, ResultRow, RunOutcome } from './types.js'
import type { OperatorRunResultView } from '@ottotester/shared-types'

/** Build the full job matrix from a config (before resume-filtering). */
export function buildJobs(config: BakeoffConfig): Job[] {
  const jobs: Job[] = []
  for (const test of config.tests) {
    for (const agent of config.sweep.agents) {
      for (const model of config.sweep.models) {
        for (let repeat = 1; repeat <= config.sweep.repeats; repeat++) {
          jobs.push({
            task: test.label ?? test.templateId,
            agent,
            templateId: test.templateId,
            targetUrlOverride: test.targetUrlOverride,
            model,
            repeat,
          })
        }
      }
    }
  }
  return jobs
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000

/** Map a terminal run's drill-down into a CSV result row. */
export function mapResult(job: Job, view: OperatorRunResultView): ResultRow {
  const m = view.runMetrics
  // Errored tests count against pass-rate the same way they set the
  // outcome — otherwise a run that errored would still show a high
  // passRate, which is misleading (Copilot review).
  const total = m.testsPassed + m.testsFailed + m.testsSkipped + m.testsErrored
  const outcome: RunOutcome = m.testsFailed > 0 || m.testsErrored > 0 ? 'fail' : 'pass'
  // `checkAuth` refuses a token that can't read costs before anything runs,
  // so a missing cost here means that changed mid-sweep. Recording 0 would
  // pass for a real figure and under-count the spend cap; failing the job
  // records it as an error row instead.
  if (typeof m.totalCostCents !== 'number') {
    throw new Error(`Run ${m.runId} came back without its cost. The token may have lost global-admin authority.`)
  }
  return {
    task: job.task,
    agent: job.agent,
    templateId: job.templateId,
    model: job.model,
    repeat: job.repeat,
    outcome,
    testsPassed: m.testsPassed,
    testsFailed: m.testsFailed,
    testsSkipped: m.testsSkipped,
    passRate: total > 0 ? round3(m.testsPassed / total) : 0,
    tqi: view.scoreSummary.testCount > 0 ? Math.round(view.scoreSummary.tqi) : null,
    pqi: view.planRadar ? Math.round(view.planRadar.pqi) : null,
    hqi: view.healRadar ? Math.round(view.healRadar.hqi) : null,
    costCents: m.totalCostCents,
    totalTokens: m.totalTokens,
    durationMs: m.pipelineWallMs,
    runId: m.runId,
    startedAt: typeof m.startedAt === 'string' ? m.startedAt : new Date(m.startedAt).toISOString(),
  }
}

/** A terminal row for a run that didn't produce results (timed out or
 * errored) — so the CSV records the attempt and the resume skips it. */
function stalledRow(job: Job, outcome: 'timeout' | 'error', runId: string): ResultRow {
  return {
    task: job.task,
    agent: job.agent,
    templateId: job.templateId,
    model: job.model,
    repeat: job.repeat,
    outcome,
    testsPassed: 0,
    testsFailed: 0,
    testsSkipped: 0,
    passRate: 0,
    tqi: null,
    pqi: null,
    hqi: null,
    costCents: 0,
    totalTokens: 0,
    durationMs: 0,
    runId,
    startedAt: '',
  }
}

export type SweepEvent =
  | { type: 'done'; job: Job; row: ResultRow; spentCents: number }
  | { type: 'stalled'; job: Job; row: ResultRow }
  | { type: 'skipped-spend'; remaining: number; spentCents: number }

export interface RunSweepDeps {
  client: BakeoffClient
  csvPath: string
  /** Injectable clock for tests. Default real `setTimeout`. */
  sleep?: (ms: number) => Promise<void>
  /** Poll interval. Default 5s. */
  pollIntervalMs?: number
  onEvent?: (e: SweepEvent) => void
}

export interface SweepSummary {
  completed: number
  stalled: number
  skippedForSpend: number
  spentCents: number
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Run one job: launch, then poll until terminal or the per-run timeout.
 * Returns a result row either way (a real one, or a `timeout` stand-in). */
async function runOneJob(
  job: Job,
  deps: Required<Pick<RunSweepDeps, 'client'>> & {
    perRunTimeoutMs: number
    pollIntervalMs: number
    sleep: (ms: number) => Promise<void>
  },
): Promise<ResultRow> {
  const { runId } = await deps.client.launch({
    templateId: job.templateId,
    modelOverrides: { [job.agent]: job.model },
    ...(job.targetUrlOverride !== undefined ? { targetUrlOverride: job.targetUrlOverride } : {}),
  })

  const deadline = Date.now() + deps.perRunTimeoutMs
  // Poll until the run is terminal + materialized (poll() returns non-null)
  // or we hit the timeout.
  for (;;) {
    const view = await deps.client.poll(runId)
    if (view) return mapResult(job, view)
    if (Date.now() >= deadline) return stalledRow(job, 'timeout', runId)
    await deps.sleep(deps.pollIntervalMs)
  }
}

/** Run the given (already resume-filtered, already maxTotalRuns-capped)
 * jobs. Appends each result as it lands; stops launching new jobs once
 * cumulative spend reaches maxSpendCents. */
export async function runSweep(
  config: BakeoffConfig,
  jobs: Job[],
  deps: RunSweepDeps,
): Promise<SweepSummary> {
  const concurrency = config.run?.concurrency ?? 2
  const maxSpendCents = config.run?.maxSpendCents
  const perRunTimeoutMs = (config.run?.perRunTimeoutMin ?? 20) * 60_000
  const pollIntervalMs = deps.pollIntervalMs ?? 5_000
  const sleep = deps.sleep ?? defaultSleep

  const queue = [...jobs]
  let spentCents = 0
  let completed = 0
  let stalled = 0
  let skippedForSpend = 0
  let stopLaunching = false

  const oneDeps = { client: deps.client, perRunTimeoutMs, pollIntervalMs, sleep }

  const worker = async (): Promise<void> => {
    for (;;) {
      // Soft cap: stop launching NEW jobs once recorded spend reaches the
      // limit. A run's cost isn't known until it finishes, so with
      // concurrency > 1 the up-to-(concurrency-1) runs already in flight
      // when the limit is hit will still complete and can push the total
      // slightly over — there's no way to pre-charge an unknown cost.
      // (Copilot review — documented here and in the README.)
      if (!stopLaunching && maxSpendCents !== undefined && spentCents >= maxSpendCents) {
        stopLaunching = true
        skippedForSpend += queue.length
        deps.onEvent?.({ type: 'skipped-spend', remaining: queue.length, spentCents })
        queue.length = 0
      }
      if (stopLaunching) return
      const job = queue.shift()
      if (!job) return

      let row: ResultRow
      try {
        row = await runOneJob(job, oneDeps)
      } catch (err) {
        // Launch/poll failure — record an `error` row so the run is
        // accounted for and a re-run skips it, then carry on.
        row = stalledRow(job, 'error', '')
        appendRow(deps.csvPath, row)
        stalled++
        deps.onEvent?.({ type: 'stalled', job, row })
        void err
        continue
      }

      appendRow(deps.csvPath, row)
      spentCents += row.costCents
      if (row.outcome === 'timeout') {
        stalled++
        deps.onEvent?.({ type: 'stalled', job, row })
      } else {
        completed++
        deps.onEvent?.({ type: 'done', job, row, spentCents })
      }
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => worker()))
  return { completed, stalled, skippedForSpend, spentCents }
}
