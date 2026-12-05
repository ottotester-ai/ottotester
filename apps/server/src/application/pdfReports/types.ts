/**
 * Shared types for the PDF report platform.
 *
 * A report is `{ definition, viewModel }`. The orchestrator computes
 * the view model from the system's domain data; the print route
 * renders only from the view model (no extra fetches, no Mongo
 * queries, no domain-service calls). Versioning the definition +
 * keeping the view model fully serialized makes re-rendering an
 * archived snapshot deterministic.
 *
 * Each report owns:
 *   - a `ReportDefinition` constant (id + version) — the renderer
 *     dispatches on this so a snapshot taken today still renders
 *     identically after the live UI evolves.
 *   - a typed `ViewModel` interface — the complete payload the print
 *     route consumes.
 *
 * Bump `version` when the view-model shape changes incompatibly (any
 * persisted snapshot of the old shape must keep rendering correctly).
 */

// ── Common ──────────────────────────────────────────────────────────

/** A report definition — `id` selects which renderer; `version` pins
 * the contract so an archived view model still matches the original
 * output after the live UI evolves. */
export interface ReportDefinition {
  readonly id: string
  readonly version: number
}

// ── Variant quality report (Slice 1) ────────────────────────────────

/** Report identity for the variant-quality report. Bump `version`
 * if `VariantQualityViewModel`'s shape changes INCOMPATIBLY — i.e.
 * an old snapshot would no longer render correctly under the
 * current layout, OR the layout would crash on the old shape.
 *
 * Additive changes that are safe with the current layout do NOT
 * require a version bump:
 *   - New OPTIONAL fields the layout treats as null/empty by
 *     default (for example `suiteTests: VqSuiteTest[] | null`;
 *     the layout's `suiteTests !== null` guard handles old
 *     snapshots where the field is `undefined` identically to
 *     the explicit `null` case).
 *   - Pure copy / typography / page-break-CSS changes in the layout
 *     that don't read new fields.
 *
 * Bump REQUIRED for:
 *   - Removed fields the layout still reads.
 *   - Renamed fields.
 *   - Repurposed fields whose semantics changed.
 *   - New REQUIRED fields the layout dereferences without a guard.
 */
export const VARIANT_QUALITY_REPORT: ReportDefinition = {
  id: 'variant-quality',
  version: 1,
} as const

/** Headline metric on the variant-quality report — value + optional
 * Δ-vs-prior-window. */
export interface VqHeadlineMetric {
  label: string
  value: string
  /** Δ vs the prior half of the trend window. */
  delta?: { direction: 'up' | 'down' | 'flat'; text: string }
}

/** One row in the variant-quality triage section. Mirrors the
 * three buckets the dashboard's triage tabs render (coverage was
 * expanded from just new+persistent to all three so the PDF
 * matches the dashboard's content). */
export interface VqAttentionRow {
  testName: string
  /** `'new'` = passing-or-absent in prior, failing in latest;
   * `'persistent'` = failing in both;
   * `'flaky'` = mixed pass/fail in window. Same three buckets the
   * dashboard's triage tabs render. */
  kind: 'new' | 'persistent' | 'flaky'
  /** Persistent-only: consecutive failing runs ending at the latest. */
  streak?: number
  /** Categorized error type, when known (e.g. `'selector-not-found'`,
   * `'assertion-failure'`). */
  errorType?: string
}

/** Trend point — minimal shape for a pass-rate line on the report. */
export interface VqTrendPoint {
  runId: string
  /** ISO 8601. */
  createdAt: string
  /** `[0, 1]`. */
  passRate: number
}

/** Health verdict (mirrors the dashboard's badge). */
export interface VqHealthVerdict {
  label: string
  tone: 'success' | 'warning' | 'destructive'
}

/** One row in the suite-scoped "Tests in suite" inventory section.
 * Populated only when the report is suite-filtered — gives the
 * reader a full roster of what's in the suite, not just the
 * failures the triage panel surfaces. */
export interface VqSuiteTest {
  testName: string
  status: 'passed' | 'failed' | 'skipped' | 'timedOut' | 'interrupted'
  durationMs: number
}

// ── Run-detail report (Slice 2) ─────────────────────────────────────

/** Report identity for the run-detail report. */
export const RUN_DETAIL_REPORT: ReportDefinition = {
  id: 'run-detail',
  version: 1,
} as const

/** Regression delta summary on the run-detail report. `null` for
 * discovery runs (regression delta is ill-defined when the test set
 * shifts run-to-run) — the layout shows a "not applicable" note. */
export interface RdRegressionSummary {
  /** Prior replay run on the same variant; `null` for the first run. */
  priorRunId: string | null
  newlyFailing: number
  newlyPassing: number
  persistentlyFailing: number
  flipped: number
}

/** Defect-type tally — mirrors the dashboard's product / broken split
 * (the categorization rules live in `runDetail.ts`). */
export interface RdDefectTypeCounts {
  product: number
  broken: number
  uncategorized: number
}

/** One failing test row in the report. */
export interface RdFailingTest {
  testName: string
  errorType: string
  /** Already truncated by `getFailureSummary`. */
  errorPreview: string
}

/** A captured console / pageError event on a test.
 * Mirrors `ConsoleLogEntryPersisted` on TestExecution; redeclared here
 * so the view-model types stay self-contained (and mirror-able to the
 * frontend print types, which can't import server models). */
export interface IssueConsoleEvent {
  kind: 'pageError' | 'console-error' | 'console-warn'
  message: string
  errorName?: string
  source?: string
  /** Milliseconds from test start — the detailed PDF's timeline axis. */
  relativeMs: number
}

/** A captured network event on a test. Mirrors
 * `NetworkLogEntryPersisted`. */
export interface IssueNetworkEvent {
  method: string
  url: string
  status?: number
  durationMs?: number
  relativeMs: number
  pending: boolean
}

/** One affected-test row in the run-summary PDF's Issues section — lean
 * (counts + result only; the full events live in the detailed PDF). */
export interface RdIssueTestRow {
  testName: string
  status: 'passed' | 'failed' | 'skipped' | 'timedOut' | 'interrupted'
  consoleCount: number
  networkCount: number
}

/** Captured-issues roll-up on the run-summary PDF.
 * Absent when the run captured no events (the layout omits the whole
 * section). The test list is capped server-side; `more` is how many
 * affected tests were omitted past the cap. */
export interface RdIssuesSummary {
  consoleCount: number
  networkCount: number
  /** Number of tests with at least one captured event. */
  testCount: number
  tests: RdIssueTestRow[]
  more: number
}

/** Run-detail view model — v1. */
export interface RunDetailViewModel {
  definition: ReportDefinition
  /** ISO 8601 — server time the snapshot was generated. */
  generatedAt: string
  /** IANA zone the report prints its times in: the reader's zone for a
   * PDF someone downloads or emails to themselves, UTC for the email sent
   * when a run finishes. Optional so a snapshot saved before reports
   * carried a zone still renders; the layouts read a missing zone as UTC,
   * which is what those snapshots always printed. */
  timeZone?: string
  context: {
    appName: string
    variantName: string
    suiteName: string | null
    runId: string
    runType: 'discovery' | 'replay'
    status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
    startedAt: string
    completedAt: string | null
    durationMs: number | null
    /** Tag map carried by the run (release, environment, baseline, …). */
    /** Optional in the type because Mongoose's Mixed-type snapshot
     * round-trip drops empty objects between write and read — the
     * orchestrator writes `{}`, the consumer sometimes reads
     * `undefined`. Consumer guards (`tags ?? {}`) are the
     * authoritative behavior; the type encodes reality. */
    tags?: Record<string, string>
  }
  /** Headline counts from the run's embedded `summary` doc. */
  summary: {
    total: number
    passed: number
    failed: number
    skipped: number
  }
  /** Regression delta — `null` for discovery runs. */
  regression: RdRegressionSummary | null
  failures: {
    /** Total failing tests across all categories (= product + broken
     * + uncategorized). */
    total: number
    byDefectType: RdDefectTypeCounts
    /** Per-`errorType` counts — the raw categorizer output. */
    byCategory: Array<{ errorType: string; count: number }>
    /** Top failing tests with their error preview. Capped server-side. */
    topFailures: RdFailingTest[]
  }
  /** Captured console/network issues roll-up. Absent
   * when the run captured nothing — additive optional field, so an
   * archived pre-Slice-4 snapshot renders identically (the layout
   * guards on its presence; no report-version bump needed). */
  issues?: RdIssuesSummary
  liveViewUrl: string
}

// ── Detailed test results report ────────────────────────────────────

/** Report identity for the detailed-test-results report. v1 ships
 * "Standard" tier (per-test error + first screenshot, no step list).
 * Bump `version` if the `DetailedTestResultsViewModel` shape changes
 * incompatibly — the optional `steps` field on each test is shape-
 * stable for a future "Rich" tier add without a version bump. */
export const DETAILED_TEST_RESULTS_REPORT: ReportDefinition = {
  id: 'detailed-test-results',
  version: 1,
} as const

/** One file section in the detailed report. Tests grouped per spec
 * file, with per-file counts so the layout can render a header
 * like `'checkout.spec.ts · 24 tests · 2 failing'`. */
export interface DtrFileSection {
  /** Spec file path. `null` for tests with no `testFile` attribution
   * (legacy data) — the layout renders them in a single bucket
   * labeled "Unattributed". */
  filePath: string | null
  counts: {
    total: number
    passed: number
    failed: number
    skipped: number
  }
  tests: DtrTest[]
}

/** Per-step row inside a test card. Optional on `DtrTest` — only
 * populated when the orchestrator runs in "Rich" tier mode
 * (deferred from v1; the field stays in the shape so a future
 * tier-bump is shape-stable). */
export interface DtrStep {
  name: string
  category: string
  status: 'passed' | 'failed' | 'skipped'
  durationMs: number
  /** ISO 8601 — step start time. */
  startedAt: string
  errorMessage?: string
  parentStepIndex?: number
}

/** One test card in the detailed report. Mirrors `TestExecution`
 * fields for the data the layout consumes; presentation-only
 * derivations live in the layout, not here. */
export interface DtrTest {
  /** Stable `TestExecution._id` for the live-report deep-link. */
  testId: string
  testName: string
  /** Reduced status — same enum the rest of the reporting module uses. */
  status: 'passed' | 'failed' | 'skipped' | 'timedOut' | 'interrupted'
  durationMs: number
  retryCount: number
  errorType?: string
  errorMessage?: string
  errorStack?: string
  /**
   * Resolved screenshot reference for the first failure-screenshot
   * attachment. The resolver lives in the orchestrator — for PDF
   * generation it's a base64 data URL (snapshot is self-contained);
   * a future native screen view would resolve it as an authed
   * artifact URL. The shape is the same; the layout doesn't care.
   * `undefined` when there's no screenshot or the resolver
   * declined to embed (e.g. cap reached, file missing).
   */
  screenshot?: string
  /** Step listing — present only at Rich tier (deferred from v1). */
  steps?: DtrStep[]
  /** Captured console/network events for this test,
   * capped server-side. Absent/empty when the test recorded none —
   * additive optional, so an archived pre-Slice-4 snapshot renders
   * identically (the layout guards on presence; no version bump). */
  console?: IssueConsoleEvent[]
  network?: IssueNetworkEvent[]
  /** How many events were dropped past the per-test cap (console +
   * network combined). 0 when nothing was truncated; the layout shows
   * a "+N more in the app" note when > 0. */
  issuesOmitted?: number
  /** Deep-link to this test in the wrapped Playwright report
   * (`#?testId=…`). Clickable in the PDF for failing tests that
   * need a deeper trace dive. */
  liveReportUrl: string
}

/**
 * Detailed test results view model — v1.
 *
 * The orchestrator produces this from `TestExecution` rows + a
 * pluggable `artifactResolver` that decides how `screenshot`
 * strings are shaped. Same view model serves the PDF endpoint
 * today (base64 data URLs) and the future JSON endpoint that
 * would back a native screen view (authed artifact URLs).
 *
 * Self-contained per the snapshot pattern — the print page
 * renders ONLY from this and nothing else (no further fetches).
 */
export interface DetailedTestResultsViewModel {
  definition: ReportDefinition
  /** ISO 8601 — server time the snapshot was generated. */
  generatedAt: string
  /** IANA zone the report prints its times in: the reader's zone for a
   * PDF someone downloads or emails to themselves, UTC for the email sent
   * when a run finishes. Optional so a snapshot saved before reports
   * carried a zone still renders; the layouts read a missing zone as UTC,
   * which is what those snapshots always printed. */
  timeZone?: string
  context: {
    appName: string
    variantName: string
    suiteName: string | null
    runId: string
    /** Echoed for completeness; v1 endpoint only serves `'replay'`. */
    runType: 'discovery' | 'replay'
    status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
    startedAt: string
    completedAt: string | null
    durationMs: number | null
    /** Optional in the type because Mongoose's Mixed-type snapshot
     * round-trip drops empty objects between write and read — the
     * orchestrator writes `{}`, the consumer sometimes reads
     * `undefined`. Consumer guards (`tags ?? {}`) are the
     * authoritative behavior; the type encodes reality. */
    tags?: Record<string, string>
  }
  summary: {
    total: number
    passed: number
    failed: number
    skipped: number
  }
  /** File sections in display order (spec file ascending). */
  files: DtrFileSection[]
  /** Link to the in-app wrapped Playwright report — the PDF
   * footer hyperlinks back so a reader can drill into trace /
   * video without leaving the take-away artifact behind. */
  liveViewUrl: string
}

// ── Variant-quality report (Slice 1) — continued ────────────────────

/** Variant-quality view model — v1. Self-contained: the print route
 * renders ONLY from this shape and nothing else. */
export interface VariantQualityViewModel {
  definition: ReportDefinition
  /** ISO 8601 — server time the snapshot was generated. */
  generatedAt: string
  /** IANA zone the report prints its times in: the reader's zone for a
   * PDF someone downloads or emails to themselves, UTC for the email sent
   * when a run finishes. Optional so a snapshot saved before reports
   * carried a zone still renders; the layouts read a missing zone as UTC,
   * which is what those snapshots always printed. */
  timeZone?: string
  context: {
    appName: string
    variantName: string
    /** Filter context printed prominently in the header. */
    windowLabel: string
    suiteName: string | null
    runTypeLabel: string
  }
  /** Live-view URL the PDF footer links back to. Server fills this
   * from the request origin so the link points at the same deployment. */
  liveViewUrl: string
  /** Health verdict, or `null` when there isn't enough data (cold start). */
  health: VqHealthVerdict | null
  headline: VqHeadlineMetric[]
  /** Newest-last. May be empty (cold start). */
  trend: VqTrendPoint[]
  /** Top New + Persistent failures. May be empty (no actionable
   * failures); the report renders an empty-state line. */
  attention: VqAttentionRow[]
  /** True when the variant has fewer than the cold-start threshold of
   * runs — the report calls it out so a low pass rate doesn't read
   * as a regression. */
  coldStart: boolean
  /** Suite-scoped test inventory — every test from the suite's most
   * recent run in the window. `null` when no suite filter is
   * applied (the variant-wide report doesn't list every test;
   * that's not its purpose). `[]` when the suite is filtered but
   * the most recent run produced no test executions. */
  suiteTests: VqSuiteTest[] | null
}
