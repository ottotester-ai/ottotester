/**
 * `/workspaces/:wid/variants/:variantId/runs/:runId` — single-run
 * drill-down.
 *
 * The page composes five queries:
 *   - useTrends — provides the prior/next-run navigation (newest-first
 *     ordering means index-1 = prior, index-(-1) = next).
 *   - useRegressionDelta — handles 400 for discovery runs gracefully.
 *   - useFailureSummary — categorized failures + per-category drilldown.
 *   - useTestRun — fetches the run document for its `testSuiteId` and
 *     its kind, `runType`, which the header title reads.
 *   - useTestSuite — fetches the suite name for the header (suite runs
 *     only).
 *
 * Loading + error states are rendered for every panel; queries never
 * silently disappear on failure.
 */
import { useMemo, useState } from 'react'
import { useParams } from 'react-router-dom'
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  FileText,
  FlaskConical,
} from 'lucide-react'
import { reasonIsForAFinishedRun } from '@ottotester/shared-types'
import { Button, Card, CardContent, Chip } from '@/components/ui'
import { CopyIconButton } from '@/components/CopyIconButton'
import { DownloadPdfButton } from '@/components/DownloadPdfButton'
import { EmailPdfButton } from '@/components/EmailPdfButton'
import { useWorkspacePath } from '@/hooks/useWorkspacePath'
import { useTrends } from './hooks/useTrends'
import {
  useRegressionDelta,
  isRegressionDeltaNotApplicable,
  type RegressionDeltaResult,
} from './hooks/useRegressionDelta'
import { useFailureSummary } from './hooks/useFailureSummary'
import { useTestRun } from './hooks/useTestRun'
import { useTestSuite } from './hooks/useTestSuite'
import { useDetailedRun } from './hooks/useDetailedRun'
import { useRunIssues } from './hooks/useRunIssues'
import type { DetailedRunResponse, RunIssueTest } from '@/lib/api'
import { generationNoComparison, runTitle, runTypeDisplayLabel } from '@/lib/api'
import { RegressionDeltaCards } from './components/RegressionDeltaCards'
import { FailureCategoryBars } from './components/FailureCategoryBars'
import { DefectTypeSplit } from './components/DefectTypeSplit'
import { StepLevelBreakdown } from './components/StepLevelBreakdown'
import { RunTagsEditor } from './components/RunTagsEditor'
import { WorkflowCard } from './components/WorkflowCard'
import { IssuesCard, ISSUES_CARD_ID } from './components/IssuesCard'
import { SkippedDuplicatesCard } from './components/SkippedDuplicatesCard'
import { cn, formatDateTime, formatDuration, formatRelativeTime } from '@/lib/utils'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { runDidExecute, createdTestCount, phaseLabel } from '@/lib/runPhases'
import type { TrendsRunEntry, TestRun } from '@/types'

/** A run's saved reason: its sentence, then, after the first blank line,
 * any compiler text it ends with, line breaks kept in a fixed-width font. */
function RunReasonText({ reason }: { reason: string }) {
  const breakAt = reason.indexOf('\n\n')
  if (breakAt === -1) return <>{reason}</>
  return (
    <>
      {reason.slice(0, breakAt)}
      <span className="mt-3 block whitespace-pre-wrap font-mono text-xs">{reason.slice(breakAt + 2)}</span>
    </>
  )
}

export default function RunDetail() {
  const params = useParams<{
    workspaceId: string
    variantId: string
    runId: string
  }>()
  const variantId = params.variantId
  const runId = params.runId
  const wp = useWorkspacePath()

  const [selectedCategory, setSelectedCategory] = useState<string | null>(null)

  // The trends fetch is the navigation backbone — it lets us find
  // prior/next without a separate endpoint. Use a generous window
  // so prior/next exists even for older runs.
  const trendsQuery = useTrends(variantId, { window: '90d', limit: 200, runType: 'all' })
  const regressionQuery = useRegressionDelta(runId)
  const failureSummaryQuery = useFailureSummary(runId)
  // Suite-name lookup: fetch the TestRun for its testSuiteId, then the
  // TestSuite for its name. Both are cached `staleTime: Infinity`, so
  // navigating between runs in the same suite hits cache after the
  // first load. The query for the suite is only enabled once we know
  // its id (or that there isn't one — discovery runs).
  const runMetaQuery = useTestRun(runId)
  const testSuiteId = runMetaQuery.data?.testSuiteId ?? null
  const suiteQuery = useTestSuite(testSuiteId)
  // Fetch per-test detail (with testCaseId resolved) when
  // the run was for a workflow-mode suite. Skip the round-trip when
  // we know it isn't a workflow (most runs).
  const isWorkflowRun = !!suiteQuery.data?.isWorkflow
  const detailedRunQuery = useDetailedRun(isWorkflowRun ? runId : undefined)

  // The captured console/network events. Always fetched
  // (the `/issues` endpoint returns only tests that have events, so a
  // clean run is a cheap empty list). Feeds BOTH the Issues card and the
  // header Issues tile, so a non-workflow run with issues surfaces them
  // too — unlike `runIssuesSummary` from the workflow-only detailed run.
  const runIssuesQuery = useRunIssues(runId)
  const issueTests = runIssuesQuery.data?.tests ?? []
  const issuesSummary = useMemo(() => aggregateIssues(issueTests), [issueTests])

  // Locate this run + its neighbors in the trend payload.
  const navigation = useMemo(() => {
    const runs = trendsQuery.data?.runs ?? []
    const idx = runs.findIndex((r) => r.runId === runId)
    if (idx === -1) {
      return { current: null, prior: null, next: null }
    }
    // Newest-first: prior in time = idx + 1, next = idx - 1.
    return {
      current: runs[idx],
      prior: runs[idx + 1] ?? null,
      next: runs[idx - 1] ?? null,
    }
  }, [trendsQuery.data, runId])

  if (!runId || !variantId) {
    return (
      <div className="p-8 text-sm text-muted-foreground">
        Missing run or variant id in URL.
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <RunHeader
        runId={runId}
        current={navigation.current}
        prior={navigation.prior}
        next={navigation.next}
        variantId={variantId}
        wp={wp}
        ranPhases={runMetaQuery.data?.ranPhases}
        testSuiteId={testSuiteId}
        runType={runMetaQuery.data?.runType}
        suiteName={suiteQuery.data?.name ?? null}
        suiteIsLoading={
          // Loading while the run document is in flight (the title
          // needs its suite and kind), then while a suite run's suite
          // name is.
          runMetaQuery.isLoading ||
          (!!testSuiteId && suiteQuery.isLoading)
        }
      />

      {/* When a run failed to RUN its tests (a load/compile/runner
          error), say so plainly instead of letting the page read as a clean
          empty run. Reuses the established destructive-notice style. A
          reason can end, after a blank line, with a compiler's message and
          its code frame: that part is shown with its line breaks in a
          fixed-width font, so the frame lines up as it was written. */}
      {runMetaQuery.data?.errorReason && (
        <div className="break-words rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          {/* A connection limit reason belongs to a run that did finish,
              and already says the run failed, so it stands alone. */}
          {!reasonIsForAFinishedRun(runMetaQuery.data.errorReason) && (
            <><span className="font-semibold">This run didn't finish.</span>{' '}</>
          )}
          <RunReasonText reason={runMetaQuery.data.errorReason} />
        </div>
      )}

      <SummaryRow
        current={navigation.current}
        prior={navigation.prior}
        runMeta={runMetaQuery.data ?? null}
        wp={wp}
        runIssuesSummary={issuesSummary}
        onIssuesClick={() =>
          document
            .getElementById(ISSUES_CARD_ID)
            ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
        }
      />

      <RunTagsEditor runId={runId} tags={runMetaQuery.data?.tags ?? undefined} />

      {/* Workflow card. Only renders when the run was
          for a workflow-mode suite AND we have the detailed-run
          payload (with resolved testCaseIds for member-to-row
          attribution). For batch suites this slot is empty and the
          existing failure-category view drives the page. */}
      {isWorkflowRun && suiteQuery.data && detailedRunQuery.data && (
        <WorkflowCard suite={suiteQuery.data} tests={detailedRunQuery.data.tests} />
      )}

      <RegressionDeltaSection
        isLoading={regressionQuery.isLoading}
        error={regressionQuery.error}
        data={regressionQuery.data}
      />

      {/* Captured console/network issues. Renders nothing
          when the run captured none (the card returns null on an empty
          list), so a clean run shows no card. Keyed on runId so the
          card's expand/collapse state resets when navigating between
          runs (RunDetail re-renders with a new runId without unmounting). */}
      <IssuesCard
        key={runId}
        tests={issueTests}
        isLoading={runIssuesQuery.isLoading}
      />

      {/* Tests the semantic dedup dropped as near-duplicates.
          Renders nothing when the run had no dedup activity. */}
      <SkippedDuplicatesCard run={runMetaQuery.data} />

      {/* Failures by category */}
      {failureSummaryQuery.isLoading ? (
        <p className="text-sm text-muted-foreground">Loading failure summary…</p>
      ) : failureSummaryQuery.error ? (
        <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          Failed to load failure summary:{' '}
          {failureSummaryQuery.error instanceof Error
            ? failureSummaryQuery.error.message
            : 'Unknown error'}
        </div>
      ) : failureSummaryQuery.data ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold">Failures by category</h2>
            {selectedCategory && (
              <Button variant="bare"
                onPress={() => setSelectedCategory(null)}
                className="text-xs text-muted-foreground hover:text-foreground"
              >
                Clear filter
              </Button>
            )}
          </div>
          <DefectTypeSplit summary={failureSummaryQuery.data} />
          <FailureCategoryBars
            summary={failureSummaryQuery.data}
            selected={selectedCategory}
            onSelect={setSelectedCategory}
          />

          {/* Step-level breakdown (stubbed — see component) */}
          <StepLevelBreakdown
            categoryFilter={
              selectedCategory
                ? failureSummaryQuery.data.byCategory.find(
                    (c) => c.errorType === selectedCategory,
                  ) ?? null
                : null
            }
            tests={(selectedCategory
              ? failureSummaryQuery.data.byCategory.find(
                  (c) => c.errorType === selectedCategory,
                )?.tests ?? []
              : failureSummaryQuery.data.byCategory.flatMap((c) => c.tests)
            ).slice(0, 10)}
          />
        </div>
      ) : null}
    </div>
  )
}

interface RunHeaderProps {
  runId: string
  current: TrendsRunEntry | null
  prior: TrendsRunEntry | null
  next: TrendsRunEntry | null
  variantId: string
  wp: (path: string) => string
  /** From the TestRun document; null when the run isn't a suite run. */
  testSuiteId: string | null
  /** The run's kind, from the TestRun document, so this title matches
   * the Runs list's. Absent on runs from before kinds were recorded. */
  runType?: TestRun['runType']
  /** Resolved suite name once the suite query lands. Null while
   * loading or when the run has no `testSuiteId`. */
  suiteName: string | null
  /** True while either the TestRun fetch or the dependent TestSuite
   * fetch is in flight. Used to avoid flashing the fallback label
   * before the real name resolves. */
  suiteIsLoading: boolean
  /** Which phases this run ran. When `execute` was skipped, the
   * header shows a chip marking which phases ran (skipped ones dimmed),
   * matching the Planned/Generated summary the page shows below. */
  ranPhases?: TestRun['ranPhases']
}

export function RunHeader({
  runId,
  current,
  prior,
  next,
  variantId,
  wp,
  testSuiteId,
  runType,
  suiteName,
  suiteIsLoading,
  ranPhases,
}: RunHeaderProps) {
  const tz = useUserTimezone()
  // The title, by the rule the Runs list uses (`runTitle`): a suite
  // run's suite name, or "Test Suite Run" when the suite is gone; else
  // the kind the run recorded, "Generation" or "Replay"; else "Test
  // Run" for a run from before kinds were recorded. It reads only the
  // run document, never `current`: the trends list covers recent runs
  // only, and an older run must be titled here as it is everywhere
  // else. While the run or its suite loads, a soft placeholder keeps
  // the header from flashing the wrong title.
  const suiteLabel = suiteIsLoading
    ? 'Loading suite…'
    : runTitle({ testSuiteId: testSuiteId ?? undefined, runType }, suiteName ?? undefined)

  return (
    <div className="flex items-start justify-between gap-4 flex-wrap">
      <div className="min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <h1 className="text-xl font-bold truncate" title={suiteLabel}>
            {suiteLabel}
          </h1>
          {/* The kind, only where the title doesn't already say it: on a
              suite run, whose title is the suite's name. From the run
              document, like the title, so it shows for runs the trends
              list doesn't cover. */}
          {testSuiteId && runType && (
            <Chip className="hover:bg-transparent">{runTypeDisplayLabel(runType)}</Chip>
          )}
          {/* Phases chip: only shown when execution was skipped, so a
              full run's header is visually unchanged. Skipped phases are
              dimmed/struck so it reads as "did Plan + Generate, not Run/Heal". */}
          {ranPhases && !runDidExecute(ranPhases) && (
            <span className="inline-flex items-center gap-1" title="What this run did">
              {(['plan', 'generate', 'execute', 'heal'] as const).map((ph) => {
                const did = ranPhases.includes(ph)
                const label = phaseLabel(ph)
                return (
                  <Chip
                    key={ph}
                    className={cn('hover:bg-transparent', 'text-[10px] px-1.5 py-0', !did && 'opacity-40 line-through')}
                  >
                    {label}
                  </Chip>
                )
              })}
            </span>
          )}
        </div>
        {current && (
          <div className="flex items-center gap-3 mt-2 text-xs text-muted-foreground flex-wrap">
            <span>{formatDateTime(current.createdAt, 'absolute', tz)}</span>
            <span>·</span>
            <span>{formatDuration(current.durationMs)}</span>
            {/* Run tags (release / environment / …) are shown — and
                edited — in the Tags panel below; the header
                stays run-identity only. */}
            <span className="text-muted-foreground/60">
              {formatRelativeTime(new Date(current.createdAt), tz)}
            </span>
            {/* Run id is intentionally NOT rendered as visible text
                (was a `runId: <uuid>` chip pre-refactor). It's still
                in the URL bar for anyone who needs it, and the
                icon-only copy button keeps the one-click-to-clipboard
                affordance for support tickets, the Admin → Analytics
                drill-down (the Run picker / `?run=<id>` drawer), and
                Phoenix trace correlation. Hidden by default because
                the UUID was cognitive overload for the everyday-user
                read of this page; surfaced as a hover-discoverable
                trailing action. */}
            <CopyIconButton value={runId} title="Copy run id" />
          </div>
        )}
        {/* "Detailed test results" is the primary action on this page —
            placed directly below the suite name + metadata so it sits
            with the run identity rather than getting visually clustered
            with the Prior/Next navigation in the right rail. Filled
            primary variant so it pops as the page's main call-to-action.
            The "Save as PDF" download icon doesn't live here — it sits
            in the right-side action cluster with Prior/Next so it's at
            the far right of the page, matching the convention used by
            VariantDashboard and every other "save current view as PDF"
            affordance. A prior placement inside this row used
            `ml-auto`, but that only pushed it to the right edge of THIS
            column, leaving it visually centered on the page. */}
        {/* A run that didn't execute has no execution report (it
            would open empty), so hide this action for non-exec runs. The
            "View tests" action lives in the produced summary below instead.
            ranPhases absent → legacy/executed run, button shown as before. */}
        {runDidExecute(ranPhases) && (
          <div className="mt-3">
            <Button
              variant="default"
              size="sm"
              href={runId ? wp(`/runs/${runId}/report`) : undefined}
              title="Open detailed test results"
            >
              <FileText className="h-3.5 w-3.5 mr-1" />
              Detailed test results
            </Button>
          </div>
        )}
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <div className="flex items-center rounded-md border bg-background">
          {prior ? (
            <Button variant="ghost" size="sm" href={wp(`/variants/${variantId}/runs/${prior.runId}`)} title="Prior run" className="rounded-r-none">
              <ArrowLeft className="h-3.5 w-3.5 mr-1" />
              Prior
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              disabled
              className="rounded-r-none"
              title="No prior run"
            >
              <ArrowLeft className="h-3.5 w-3.5 mr-1" />
              Prior
            </Button>
          )}
          <div className="w-px h-6 bg-border" />
          {next ? (
            <Button variant="ghost" size="sm" href={wp(`/variants/${variantId}/runs/${next.runId}`)} title="Next run" className="rounded-l-none">
              Next
              <ArrowRight className="h-3.5 w-3.5 ml-1" />
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              disabled
              className="rounded-l-none"
              title="No next run"
            >
              Next
              <ArrowRight className="h-3.5 w-3.5 ml-1" />
            </Button>
          )}
        </div>
        {/* "Save run summary as PDF" — lives in the right-side cluster
            so it sits at the page's far-right edge, matching the
            VariantDashboard convention. `runId` is required at this
            point: `RunHeaderProps.runId: string` (non-optional) and
            `RunDetail` returns early when `!runId || !variantId` above
            this render. */}
        <DownloadPdfButton
          url={`/api/reports/run/${runId}/pdf`}
          title="Save run summary as PDF"
        />
        <EmailPdfButton
          url={`/api/reports/run/${runId}/pdf/email`}
          title="Email me this run summary"
        />
      </div>
    </div>
  )
}

/** The comparison with the last run, by what the comparison request
 * returned. A failed request shows its error. A run the comparison
 * doesn't apply to, a Generation run, gets the page's own sentence,
 * never the server's message: that one is written for API callers
 * and carries the run id. Exported so tests can render it, as
 * `RunHeader` is. */
export function RegressionDeltaSection({
  isLoading,
  error,
  data,
}: {
  isLoading: boolean
  error: unknown
  data: RegressionDeltaResult | undefined
}) {
  if (isLoading) {
    return <p className="text-sm text-muted-foreground">Loading regression delta…</p>
  }
  if (error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
        Failed to load regression delta:{' '}
        {error instanceof Error ? error.message : 'Unknown error'}
      </div>
    )
  }
  if (isRegressionDeltaNotApplicable(data)) {
    return (
      <Card>
        <CardContent className="p-4">
          <p className="text-sm">
            <span className="font-medium">{generationNoComparison.lead}</span>{' '}
            <span className="text-muted-foreground">{generationNoComparison.detail}</span>
          </p>
        </CardContent>
      </Card>
    )
  }
  if (!data) return null
  return (
    <div className="space-y-2">
      <h2 className="text-base font-semibold">vs prior run</h2>
      <RegressionDeltaCards delta={data} />
    </div>
  )
}

/** Aggregate the per-test captured events into the run-level summary the
 * Issues tile consumes. Derived from the event lists so
 * the tile and the Issues card always agree. Returns undefined when there
 * are no events, so the tile stays absent on a clean run. */
function aggregateIssues(
  tests: readonly RunIssueTest[],
): DetailedRunResponse['runIssuesSummary'] {
  if (tests.length === 0) return undefined
  let errors = 0
  let warns = 0
  let pageErrors = 0
  let count = 0
  let severe = 0
  for (const t of tests) {
    for (const c of t.console) {
      if (c.kind === 'console-error') errors++
      else if (c.kind === 'console-warn') warns++
      else if (c.kind === 'pageError') pageErrors++
    }
    for (const n of t.network) {
      count++
      if (n.status !== undefined && n.status >= 500) severe++
    }
  }
  return { console: { errors, warns, pageErrors }, network: { count, severe } }
}

/**
 * Run summary for a run that planned/generated but didn't execute
 * (Run/Heal off). Such a run writes no execution summary, so the execution
 * cards have nothing to show; instead we surface what it DID produce
 * (Planned/Generated) and a path to the tests, so the operator sees the work
 * landed rather than four zeros (or, before the fix, an endless "Loading…").
 * Mirrors the execution cards' styling so the page reads consistently.
 * Exported so the by-count presentation is locked in a test without rendering
 * the whole drill-down.
 */
export function ProducedSummary({
  runMeta,
  viewTestsHref,
}: {
  runMeta: TestRun
  /** Where "View tests" goes: the Tests page. */
  viewTestsHref: string
}) {
  const planned = runMeta.plannedCount ?? 0
  const generated = runMeta.generatedCount ?? 0
  const created = createdTestCount(runMeta)
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Card>
          <CardContent className="p-4">
            <div className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Planned</div>
            <div className="mt-1 text-2xl font-bold leading-tight tabular-nums">{planned}</div>
            <div className="mt-1 text-xs text-muted-foreground">test cases</div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <div className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Generated</div>
            <div className="mt-1 text-2xl font-bold leading-tight tabular-nums">{generated}</div>
            <div className="mt-1 text-xs text-muted-foreground">scripts written</div>
          </CardContent>
        </Card>
      </div>
      <div className="flex items-start gap-2 rounded-md border bg-muted/40 px-3 py-2.5 text-sm">
        <CheckCircle2 className="h-4 w-4 text-success mt-0.5 shrink-0" />
        <span>
          <strong>
            {created} test{created === 1 ? '' : 's'} {created === 1 ? 'was' : 'were'} created — not run yet.
          </strong>{' '}
          Turn on Run next time to execute them, or open them now.
        </span>
      </div>
      <Button variant="default" size="sm" href={viewTestsHref}>
        <FlaskConical className="h-3.5 w-3.5 mr-1" />
        View tests
      </Button>
    </div>
  )
}

export function SummaryRow({
  current,
  prior,
  runMeta,
  wp,
  runIssuesSummary,
  onIssuesClick,
}: {
  current: TrendsRunEntry | null
  prior: TrendsRunEntry | null
  /** The persisted run — its `ranPhases` tells whether this run
   * executed, and its planned/generated counts drive the produced view for a
   * non-execution run (which has no `current`/execution summary at all). */
  runMeta: TestRun | null
  /** Workspace path helper for the "View tests" link. */
  wp: (path: string) => string
  /** Run-level run-health aggregate. When present, renders as a fifth tile on
   * the summary row alongside Tests run / Passed / Failed /
   * Duration. Absent → tile omitted entirely (no extra column on
   * the grid, no placeholder noise). */
  runIssuesSummary?: DetailedRunResponse['runIssuesSummary']
  /** Click handler for the Issues tile; scrolls to the
   * Issues card. Only the Issues tile is interactive. */
  onIssuesClick?: () => void
}) {

  // A run that didn't execute (Run/Heal off) never writes an execution
  // summary, so `current` (the trends/RunExecutionSummary-backed entry) is
  // always null for it — which is exactly why this row used to hang on
  // "Loading…". Detect it from the persisted run's `ranPhases` and show what it
  // produced instead. `ranPhases` absent → legacy run; fall through to the
  // execution view below.
  const ranExecute = runDidExecute(runMeta?.ranPhases)
  if (runMeta && !ranExecute) {
    return <ProducedSummary runMeta={runMeta} viewTestsHref={wp('/tests')} />
  }

  if (!current) {
    return (
      <div className="rounded-lg border border-dashed bg-muted/20 p-6 text-center text-sm text-muted-foreground">
        Loading run details…
      </div>
    )
  }
  interface Card {
    label: string
    display: string | number
    numericDelta: { direction: 'good' | 'bad' | 'flat'; text: string } | null
    /** A muted sub-line rendered WITHOUT the "vs prior:" prefix — used
     * by the Issues tile for its console/network breakdown, which is a
     * snapshot of this run, not a comparison. */
    subText?: string
    /** When set, the tile is interactive — only the Issues tile uses
     * this, to scroll to the Issues card. */
    onPress?: () => void
  }
  const cards: Card[] = [
    {
      label: 'Tests run',
      display: current.totalTests,
      numericDelta: prior !== null ? deltaNum(current.totalTests, prior.totalTests, 'count') : null,
    },
    {
      label: 'Passed',
      display: current.passed,
      numericDelta: prior !== null ? deltaNum(current.passed, prior.passed, 'good') : null,
    },
    {
      label: 'Failed',
      display: current.failed,
      numericDelta: prior !== null ? deltaNum(current.failed, prior.failed, 'bad') : null,
    },
    {
      label: 'Duration',
      display: formatDuration(current.durationMs),
      numericDelta: deltaStr(current.durationMs, prior?.durationMs),
    },
  ]
  // Issues tile — only when the run carries a
  // populated aggregate. No vs-prior delta on this tile (these counts
  // are a signal snapshot, not an outcome compared to the prior run);
  // a `subText` breakdown line shows the console/network split under the
  // headline, rendered WITHOUT the "vs prior:" prefix the delta line uses.
  if (runIssuesSummary) {
    const consoleCount =
      runIssuesSummary.console.errors +
      runIssuesSummary.console.warns +
      runIssuesSummary.console.pageErrors
    const networkCount = runIssuesSummary.network.count
    cards.push({
      label: 'Issues',
      display: consoleCount + networkCount,
      numericDelta: null,
      subText: `${consoleCount} console · ${networkCount} network`,
      onPress: onIssuesClick,
    })
  }
  return (
    <div className={cards.length === 5 ? "grid grid-cols-2 md:grid-cols-5 gap-3" : "grid grid-cols-2 md:grid-cols-4 gap-3"}>
      {cards.map((c) => {
        const numericDelta = c.numericDelta
        const clickable = !!c.onPress
        // A button holds only inline content, so inside the Issues tile's
        // button the lines are spans drawn as blocks; elsewhere they're divs.
        const Line = clickable ? 'span' : 'div'
        const body = (
          <Line className="block p-4">
            <Line className="block text-xs font-medium text-muted-foreground uppercase tracking-wide">
              {c.label}
            </Line>
            <Line className="block mt-1 text-2xl font-bold leading-tight tabular-nums">
              {c.display}
            </Line>
            {numericDelta ? (
              <Line
                className={cn(
                  'block mt-1 text-xs',
                  numericDelta.direction === 'good' && 'text-success',
                  numericDelta.direction === 'bad' && 'text-destructive',
                  numericDelta.direction === 'flat' && 'text-muted-foreground',
                )}
              >
                vs prior: {numericDelta.text}
              </Line>
            ) : c.subText ? (
              <Line className="block mt-1 text-xs text-muted-foreground">
                {c.subText}
              </Line>
            ) : (
              <Line className="block mt-1 text-xs text-muted-foreground">
                {prior ? '' : 'no prior run'}
              </Line>
            )}
          </Line>
        )
        return (
          clickable ? (
            // The Issues tile jumps to the Issues card: a real button with
            // the card's look, so Enter and Space work and a screen reader
            // hears a button.
            <Button
              key={c.label}
              variant="bare"
              type="button"
              title="View issues"
              onPress={c.onPress}
              className="block w-full text-left rounded-lg border bg-card text-card-foreground shadow-xs cursor-pointer transition-colors hover:border-primary"
            >
              {body}
            </Button>
          ) : (
            <Card key={c.label}>{body}</Card>
          )
        )
      })}
    </div>
  )
}

function deltaNum(
  current: number,
  prior: number,
  kind: 'count' | 'good' | 'bad',
): { direction: 'good' | 'bad' | 'flat'; text: string } {
  const diff = current - prior
  if (diff === 0) return { direction: 'flat', text: 'no change' }
  const arrow = diff > 0 ? '▲' : '▼'
  let direction: 'good' | 'bad' | 'flat' = 'flat'
  if (kind === 'good') direction = diff > 0 ? 'good' : 'bad'
  else if (kind === 'bad') direction = diff > 0 ? 'bad' : 'good'
  return { direction, text: `${arrow} ${Math.abs(diff)}` }
}

function deltaStr(
  current: number,
  prior: number | undefined,
): { direction: 'good' | 'bad' | 'flat'; text: string } | null {
  if (prior === undefined) return null
  const diff = current - prior
  if (Math.abs(diff / Math.max(prior, 1)) < 0.02) {
    return { direction: 'flat', text: 'no change' }
  }
  const arrow = diff > 0 ? '▲' : '▼'
  const direction = diff > 0 ? 'bad' : 'good'
  return { direction, text: `${arrow} ${formatDuration(Math.abs(diff))}` }
}
