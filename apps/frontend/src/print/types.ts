/**
 * Frontend mirror of the server's `application/pdfReports/types.ts`
 * — the view-model shapes the print route renders.
 *
 * Hand-kept like the rest of `apps/frontend/src/types/index.ts`:
 * change the server type and update here. The fields/optionality must
 * match exactly. Bump `version` (on both sides) when the shape changes
 * incompatibly so an archived snapshot keeps rendering correctly via
 * its versioned layout.
 */

export interface ReportDefinition {
  id: string
  version: number
}

// ── Variant quality report ──────────────────────────────────────────

export interface VqHeadlineMetric {
  label: string
  value: string
  delta?: { direction: 'up' | 'down' | 'flat'; text: string }
}

export interface VqAttentionRow {
  testName: string
  kind: 'new' | 'persistent' | 'flaky'
  streak?: number
  errorType?: string
}

export interface VqTrendPoint {
  runId: string
  /** ISO 8601. */
  createdAt: string
  /** `[0, 1]`. */
  passRate: number
}

export interface VqHealthVerdict {
  label: string
  tone: 'success' | 'warning' | 'destructive'
}

export interface VqSuiteTest {
  testName: string
  status: 'passed' | 'failed' | 'skipped' | 'timedOut' | 'interrupted'
  durationMs: number
}

export interface VariantQualityViewModel {
  definition: ReportDefinition
  generatedAt: string
  /** IANA zone to print times in. Missing on snapshots saved before
   * reports carried a zone; read it as UTC, which they always printed. */
  timeZone?: string
  context: {
    appName: string
    variantName: string
    windowLabel: string
    suiteName: string | null
    runTypeLabel: string
  }
  liveViewUrl: string
  health: VqHealthVerdict | null
  headline: VqHeadlineMetric[]
  trend: VqTrendPoint[]
  attention: VqAttentionRow[]
  coldStart: boolean
  /** Suite-scoped test inventory — every test from the suite's
   * most recent run in the window. `null` when no suite filter
   * is applied; `[]` when filtered but the latest run is empty. */
  suiteTests: VqSuiteTest[] | null
}

// ── Run-detail report ───────────────────────────────────────────────

export interface RdRegressionSummary {
  priorRunId: string | null
  newlyFailing: number
  newlyPassing: number
  persistentlyFailing: number
  flipped: number
}

export interface RdDefectTypeCounts {
  product: number
  broken: number
  uncategorized: number
}

export interface RdFailingTest {
  testName: string
  errorType: string
  errorPreview: string
}

// Captured console/network issues in the exports.
// Mirrors the server's pdfReports/types.ts; keep in lockstep.
export interface IssueConsoleEvent {
  kind: 'pageError' | 'console-error' | 'console-warn'
  message: string
  errorName?: string
  source?: string
  relativeMs: number
}
export interface IssueNetworkEvent {
  method: string
  url: string
  status?: number
  durationMs?: number
  relativeMs: number
  pending: boolean
}
export interface RdIssueTestRow {
  testName: string
  status: 'passed' | 'failed' | 'skipped' | 'timedOut' | 'interrupted'
  consoleCount: number
  networkCount: number
}
export interface RdIssuesSummary {
  consoleCount: number
  networkCount: number
  testCount: number
  tests: RdIssueTestRow[]
  more: number
}

export interface RunDetailViewModel {
  definition: ReportDefinition
  generatedAt: string
  /** IANA zone to print times in. Missing on snapshots saved before
   * reports carried a zone; read it as UTC, which they always printed. */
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
  regression: RdRegressionSummary | null
  failures: {
    total: number
    byDefectType: RdDefectTypeCounts
    byCategory: Array<{ errorType: string; count: number }>
    topFailures: RdFailingTest[]
  }
  /** Captured console/network issues roll-up; absent
   * when the run captured nothing. */
  issues?: RdIssuesSummary
  liveViewUrl: string
}

// ── Detailed test results report ────────────────────────────────────

export interface DtrStep {
  name: string
  category: string
  status: 'passed' | 'failed' | 'skipped'
  durationMs: number
  startedAt: string
  errorMessage?: string
  parentStepIndex?: number
}

export interface DtrTest {
  testId: string
  testName: string
  status: 'passed' | 'failed' | 'skipped' | 'timedOut' | 'interrupted'
  durationMs: number
  retryCount: number
  errorType?: string
  errorMessage?: string
  errorStack?: string
  /** Resolved screenshot reference — data URL (PDF mode) or
   * authed URL (future native mode). Component is mode-agnostic. */
  screenshot?: string
  steps?: DtrStep[]
  /** Captured console/network events for this test,
   * capped server-side. */
  console?: IssueConsoleEvent[]
  network?: IssueNetworkEvent[]
  /** Events dropped past the per-test cap (console + network). */
  issuesOmitted?: number
  /** Deep-link to this test in the wrapped Playwright report. */
  liveReportUrl: string
}

export interface DtrFileSection {
  filePath: string | null
  counts: {
    total: number
    passed: number
    failed: number
    skipped: number
  }
  tests: DtrTest[]
}

export interface DetailedTestResultsViewModel {
  definition: ReportDefinition
  generatedAt: string
  /** IANA zone to print times in. Missing on snapshots saved before
   * reports carried a zone; read it as UTC, which they always printed. */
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
  files: DtrFileSection[]
  liveViewUrl: string
}

// ── Generic snapshot envelope ───────────────────────────────────────

/** What `GET /api/print/snapshot/:id` returns. */
export interface SnapshotEnvelope {
  definitionId: string
  definitionVersion: number
  viewModel: unknown
  generatedAt: string
}
