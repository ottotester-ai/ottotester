/**
 * CLI-local types. The wire shapes (`RunLaunchRequest`,
 * `OperatorRunResultView`, …) come from `@ottotester/shared-types`; these
 * are the bake-off CONFIG and the per-run RESULT row, which are the CLI's
 * own surface and not shared with the server.
 */
/** The agents the bake-off sweeps. The auditor is deliberately excluded:
 * it produces the scores, so it's the fixed ruler — sweeping it would make
 * scores incomparable across runs. Each worker agent is judged by
 * its own quality metric (planner → PQI, generator → TQI, healer → HQI). */
export const WORKER_AGENTS = ['planner', 'generator', 'healer'] as const
export type BakeoffWorkerAgent = (typeof WORKER_AGENTS)[number]

/** Which quality column in results.csv is the agent's headline metric. */
export const AGENT_METRIC: Record<BakeoffWorkerAgent, 'pqi' | 'tqi' | 'hqi'> = {
  planner: 'pqi',
  generator: 'tqi',
  healer: 'hqi',
}

/** A test the bake-off runs — one OttoTester run template, run once per
 * (agent × model × repeat). */
export interface BakeoffTest {
  templateId: string
  /** Friendly name shown in output + the CSV `task` column. Defaults to
   * the templateId when absent. */
  label?: string
  /** Optional per-test target URL override, passed through to the run. */
  targetUrlOverride?: string
}

/** The `bakeoff.config.json` shape. */
export interface BakeoffConfig {
  otto: { baseUrl: string; workspaceId: string }
  tests: BakeoffTest[]
  sweep: {
    /** The worker agents to sweep — each one's model is varied in turn
     * while the others stay at the instance default. (The effect stays
     * attributable: only the swept agent's model changes per run.) */
    agents: BakeoffWorkerAgent[]
    /** Candidate models, `provider:model` strings. */
    models: string[]
    /** Runs per (test × agent × model). One run is noise; the default is 3. */
    repeats: number
  }
  run?: {
    /** Max runs in flight at once. Default 2. */
    concurrency?: number
    /** Hard cap on total runs launched. The loop aborts before exceeding it. */
    maxTotalRuns?: number
    /** Hard cap on total spend (cents). The loop stops launching once a
     * completed run would push cumulative spend over this. */
    maxSpendCents?: number
    /** Per-run wait before giving up polling. Default 20. */
    perRunTimeoutMin?: number
  }
  output: { dir: string }
}

/** Terminal disposition of one bake-off run. */
export type RunOutcome = 'pass' | 'fail' | 'timeout' | 'error'

/** One row of `results.csv` — one bake-off run. */
export interface ResultRow {
  task: string
  /** The worker agent whose model this run swept. */
  agent: BakeoffWorkerAgent
  templateId: string
  model: string
  repeat: number
  outcome: RunOutcome
  testsPassed: number
  testsFailed: number
  testsSkipped: number
  /** passed / (passed + failed + skipped), 0–1, 3dp. */
  passRate: number
  tqi: number | null
  pqi: number | null
  hqi: number | null
  costCents: number
  totalTokens: number
  durationMs: number
  runId: string
  startedAt: string
}

/** One unit of work — a (test, agent, model, repeat) tuple. */
export interface Job {
  task: string
  agent: BakeoffWorkerAgent
  templateId: string
  targetUrlOverride?: string
  model: string
  repeat: number
}
