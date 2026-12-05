/**
 * Types for the matrix-sweep eval mode.
 *
 * A "matrix sweep" is the Cartesian product of {scenarios} × {configs}.
 * Each cell describes one (scenario, config) pair the harness can later
 * execute. Phase 1 only loads and lists cells — execution lands in a
 * later phase.
 */

/** A scenario: a stable description of *what* the harness should try
 * to accomplish (the intent the planner is given), plus the variant /
 * site / cap the run is wired to. Scenarios are independent of the LLM
 * models used to run them.
 *
 * File on disk: `research/eval-corpus/scenarios/*.json`.
 */
export interface Scenario {
  /** Slug used in the matrix output. Must be unique within the
   * scenarios directory. */
  id: string
  /** Natural-language description handed to the planner. */
  intent: string
  /** Variant name (the eval harness materializes a variant per run in
   * a later phase — this field is the variant the run targets). */
  variantName: string
  /** AUT root URL the scripts will be authored against. */
  siteUrl: string
  /** Hard cap on test cases per run. Defaults to 3 when omitted. */
  maxTestCases?: number
}

/** A config: a choice of LLM model per pipeline role. Configs are
 * independent of the scenario being run.
 *
 * File on disk: `research/eval-corpus/configs/*.json`.
 *
 * Model strings are NOT existence-validated here — the run-time phase
 * will reject unknown model ids. Phase 1 only checks shape.
 */
export interface Config {
  id: string
  models: {
    planner: string
    generator: string
    healer: string
    auditor: string
  }
}

/** One cell of the expanded matrix: the pairing of one scenario with
 * one config. `scenarioRef` / `configRef` are included so downstream
 * phases can read the full source records without re-loading the
 * corpus. */
export interface Cell {
  scenarioId: string
  configId: string
  expectedTestCases: number
  models: Config['models']
  scenarioRef: Scenario
  configRef: Config
}

/** Optional filters for `expandMatrix`. Each is an array of ids —
 * undefined or empty means "no filter, include all". */
export interface MatrixFilter {
  scenarios?: readonly string[]
  configs?: readonly string[]
}
