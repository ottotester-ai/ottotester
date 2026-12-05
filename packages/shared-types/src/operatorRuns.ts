/**
 * Wire contract for launching a run from outside the app and reading what
 * it produced — shared between the server and whatever headless
 * client drives it. Lifted here so a route-shape change breaks that
 * client's build instead of drifting silently, which is why the client is
 * TypeScript.
 *
 * **Two routes, not one.** Launching goes through
 * `POST /api/runs` with an ordinary workspace token; reading results first
 * went through `GET /api/admin/runs/:runId` with an operator token, because
 * a run's scores and cost lived behind a superadmin-only surface.
 * The launch types are named for that split: route-neutral where the shape
 * is shared, `Operator`-prefixed where it genuinely is admin-tier.
 *
 * These are `import type`-only on the client side, so they're erased at
 * build and add no runtime dependency to its bundle.
 *
 * Named for the routes rather than for the tool that happens to call them.
 * A shared package is where naming one consumer misleads fastest:
 * every other client reads it and infers the contract is not for them.
 */

/** The four agents whose model an operator run may override. Mirrors the
 * server's `MODEL_OVERRIDE_AGENTS`. */
export type OverridableAgent = 'planner' | 'generator' | 'healer' | 'auditor'

/**
 * Body of a run launch. Route-neutral on purpose.
 *
 * Both `POST /api/runs` (workspace, a personal access token) and
 * `POST /api/admin/runs` (operator) take this shape and reach the same
 * `launchRun`. The name said `Operator` when only the second existed, which
 * read as though the workspace route were a different contract. It is not.
 */
export interface RunLaunchRequest {
  templateId: string
  /** Per-agent model override (the swept model), `provider:model` strings. */
  modelOverrides?: Partial<Record<OverridableAgent, string>>
  /** Override the variant's target URL for this run. */
  targetUrlOverride?: string
}

/** Response of either launch route — the run has started; poll for results.
 * `OperatorRunResultView` below keeps its name because the SHAPE is the
 * admin-tier drill-down's. It is no longer admin-only to read: the
 * same payload is mounted workspace-scoped, and a client reaches it with an
 * ordinary workspace token. */
export interface RunLaunchResponse {
  runId: string
  status: string
}

/** The subset of the run drill-down (`GET /api/admin/runs/:runId`) the
 * operator client reads. The server returns a SUPERSET (the full
 * `RunDrillDownPayload`); a server-side compile-time check asserts the
 * payload still covers this view, so dropping a field the CLI reads
 * breaks the server build. Fields are nullable where the run may not
 * carry that stage (plan/heal weren't audited). */
export interface OperatorRunResultView {
  runMetrics: {
    runId: string
    /** Absent on very old rows; otherwise the run type. */
    runType?: 'discovery' | 'replay'
    /** `Date` in the server's in-memory model; an ISO string on the wire
     * (JSON-serialized) — typed as both so the compile-time coverage
     * assertion holds against the server type. The CLI reads the string. */
    startedAt: string | Date
    pipelineWallMs: number
    playwrightRuntimeMs: number
    testsPassed: number
    testsFailed: number
    testsSkipped: number
    testsErrored: number
    /** The run's raw cost in cents. Sent only to a request carrying
     * global-admin authority: everyone else gets the run's AI credits
     * instead, so a client that needs the cents checks for that authority
     * (`user.isSuperadmin` on `GET /api/me`) before it starts. */
    totalCostCents?: number
    totalTokens: number
  }
  /** Mean test quality (0–100) + how many tests were scored. */
  scoreSummary: { tqi: number; testCount: number }
  /** Plan quality — null when the plan stage wasn't audited. */
  planRadar: { pqi: number } | null
  /** Heal quality — null when nothing failed / the healer didn't run. */
  healRadar: { hqi: number } | null
  /** Scripts the run actually generated. A comparison should refuse
   * to record a quality score when this is 0 — nine rows were once written
   * for runs that produced nothing. Null on runs predating the field. */
  generatedCount: number | null
}
