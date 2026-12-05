/**
 * Workflow-mode suite rendering for the run-detail page.
 *
 * Renders one card per workflow-mode suite executed in a run. Members
 * appear in the suite's `testCaseIds` order with their step label and
 * per-row pass/fail status.
 *
 * Resolution rules:
 *
 * - Each member's status comes from the first detailed-run test row
 *   whose `testCaseId` matches the member. The same testCaseId can
 *   only appear once in `suite.testCaseIds` (membership invariant),
 *   so first-match-wins is unambiguous.
 * - Members that didn't run in this invocation render as `— not run`.
 *   Subset replays (a future feature) are the canonical case; today
 *   it surfaces if the planner skipped a member for any reason.
 * - Rows that ran but aren't members of the workflow are NOT shown in
 *   this card. They appear in the standard failure-summary view
 *   alongside the workflow card.
 *
 * Header summary is `N/M passed` where `M = suite.testCaseIds.length`
 * (the workflow's intended size, not the executed count). Skipped /
 * not-run rows don't count toward the numerator.
 */
import { Ban, CheckCircle2, Circle, MinusCircle, XCircle } from 'lucide-react'
import { Badge, Card, CardContent, Chip } from '@/components/ui'
import { formatDuration } from '@/lib/utils'
import type { DetailedRunTest } from '@/lib/api'
import type { TestSuite } from '@/types'

interface WorkflowCardProps {
  suite: TestSuite
  tests: readonly DetailedRunTest[]
}

/** Rendered status — Playwright's statuses plus two OttoTester-only
 * synthetic values:
 *   - 'not-run'  — no execution row exists for this member
 *   - 'blocked' — execution row exists with status='skipped' AND the
 *     suite is `onMemberFailure: 'skip-rest'` AND an earlier row in
 *     the workflow failed. Distinguishes prerequisite-failed-skip
 *     from operator-chosen skips.
 *
 * The relabeling is presentation-only — the underlying
 * `TestExecution.status` stays Playwright-native. A future PR could
 * promote 'blocked' to a persistent execution status if downstream
 * consumers (dashboards, analytics) need it. */
type DisplayStatus = DetailedRunTest['status'] | 'blocked' | 'not-run'

interface WorkflowRow {
  position: number
  testCaseId: string
  stepLabel: string | null
  execution: DetailedRunTest | null
  displayStatus: DisplayStatus
}

/** True when a Playwright execution status is a failure shape that
 * should cascade-skip the rest of a skip-rest workflow. */
function isFailureStatus(s: DetailedRunTest['status']): boolean {
  return s === 'failed' || s === 'timedOut' || s === 'interrupted'
}

export function WorkflowCard({ suite, tests }: WorkflowCardProps) {
  if (!suite.isWorkflow) return null

  // Build the per-member row list in suite order. Position is derived
  // from testCaseIds index (the position field was removed —
  // array order IS the order). Step labels come from
  // suite.workflowMetadata; absent labels render as the test's
  // testCaseId-truncated placeholder so the row still reads.
  // One result per member: a run that used every row of its Set also has
  // each later row's result, so the card keeps to the first row's, as
  // every view across runs does.
  const executionByCaseId = new Map<string, DetailedRunTest>()
  for (const t of tests) {
    if (t.testCaseId && t.dataRowIndex === undefined && !executionByCaseId.has(t.testCaseId)) {
      executionByCaseId.set(t.testCaseId, t)
    }
  }

  // First pass: build base rows with raw execution data.
  const baseRows = suite.testCaseIds.map((tcId, idx) => ({
    position: idx + 1,
    testCaseId: tcId,
    stepLabel: suite.workflowMetadata?.[tcId]?.stepLabel ?? null,
    execution: executionByCaseId.get(tcId) ?? null,
  }))

  // Second pass: compute display status per row. Skip-rest workflows
  // relabel `skipped` to `blocked` when an earlier row failed —
  // distinguishes prerequisite-failed cascade-skip from
  // operator-chosen skips (presentation-only).
  const isSkipRest = suite.onMemberFailure === 'skip-rest'
  const rows: WorkflowRow[] = baseRows.map((row, idx) => {
    const exec = row.execution
    let displayStatus: DisplayStatus
    if (!exec) {
      displayStatus = 'not-run'
    } else if (exec.status === 'skipped' && isSkipRest) {
      // Look back for an earlier failure that would have cascaded.
      const cascaded = baseRows.slice(0, idx).some(
        (r) => r.execution && isFailureStatus(r.execution.status),
      )
      displayStatus = cascaded ? 'blocked' : 'skipped'
    } else {
      displayStatus = exec.status
    }
    return { ...row, displayStatus }
  })

  const passed = rows.filter((r) => r.displayStatus === 'passed').length
  const total = rows.length

  // Status aggregate determines header pill flavor. All-pass = green;
  // any failure = red; otherwise neutral (some not run yet, or blocked).
  const anyFailure = rows.some((r) =>
    r.displayStatus === 'failed' ||
    r.displayStatus === 'timedOut' ||
    r.displayStatus === 'interrupted',
  )
  const allPass = passed === total && total > 0

  return (
    <Card>
      <CardContent className="p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Chip asChild className="text-[10px] px-1.5 py-0 uppercase tracking-wider hover:bg-transparent">
              <span>Workflow</span>
            </Chip>
            <h3 className="text-base font-semibold">{suite.name}</h3>
          </div>
          <StatusPill passed={passed} total={total} anyFailure={anyFailure} allPass={allPass} />
        </div>

        <div className="border rounded-md divide-y">
          {rows.map((row) => (
            <WorkflowRowItem key={row.testCaseId} row={row} />
          ))}
        </div>
      </CardContent>
    </Card>
  )
}

function StatusPill({
  passed,
  total,
  anyFailure,
  allPass,
}: {
  passed: number
  total: number
  anyFailure: boolean
  allPass: boolean
}) {
  const variant = anyFailure ? 'statusBad' : allPass ? 'statusOk' : 'statusOff'
  return (
    <Badge variant={variant} className="text-xs">
      {passed}/{total} passed
    </Badge>
  )
}

function WorkflowRowItem({ row }: { row: WorkflowRow }) {
  const { Icon, cls } = rowIcon(row.displayStatus)
  const testName = row.execution?.testName ?? null
  return (
    <div className="flex items-center gap-3 px-3 py-2 text-sm">
      <span className="text-[10px] text-muted-foreground w-5 shrink-0">{row.position}.</span>
      <Icon className={`h-4 w-4 shrink-0 ${cls}`} />
      <div className="flex-1 min-w-0">
        {row.stepLabel ? (
          <>
            <span className="font-medium">{row.stepLabel}</span>
            {testName && (
              <span className="text-xs text-muted-foreground ml-2 truncate" title={testName}>
                · {testName}
              </span>
            )}
          </>
        ) : (
          <span className="text-xs text-muted-foreground italic">
            (no step label — testCaseId {row.testCaseId.slice(0, 8)}…)
          </span>
        )}
      </div>
      {/* Run-health signal pills. Slotted between the row identity text and the
          trailing duration so the eye lands on them after the
          status icon but before the time column. Renders nothing
          when the test captured no signals — zero visual cost on
          healthy rows. */}
      <IssuesPillCluster summary={row.execution?.issuesSummary} />
      <RowTrailing row={row} />
    </div>
  )
}

/** Renders up to two small pills — one for console-side signals,
 * one for network-side signals. Pill color: amber base, flips to
 * red when the category contains a severe event (`pageError` for
 * console, HTTP 5xx for network). When the category has zero
 * events, that pill is omitted entirely. When BOTH categories are
 * empty (or the summary is absent) the cluster renders nothing.
 *
 * Inline component because the row is the only consumer today;
 * rule-of-three says extract when a second site materializes (the
 * run-tile in part 2 of this slice may turn it into a shared
 * component if the rendering matches). */
function IssuesPillCluster({ summary }: { summary?: DetailedRunTest['issuesSummary'] }) {
  if (!summary) return null
  const consoleCount = summary.console.errors + summary.console.warns + summary.console.pageErrors
  const networkCount = summary.network.count
  if (consoleCount === 0 && networkCount === 0) return null
  const consoleSevere = summary.console.pageErrors > 0
  const networkSevere = summary.network.severe > 0
  return (
    <div className="flex items-center gap-1 shrink-0">
      {consoleCount > 0 && (
        <span
          className={
            consoleSevere
              ? 'inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-destructive/10 text-destructive border border-destructive/20'
              : 'inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20'
          }
          title={
            consoleSevere
              ? `Console: ${summary.console.pageErrors} pageError, ${summary.console.errors} error, ${summary.console.warns} warn`
              : `Console: ${summary.console.errors} error, ${summary.console.warns} warn`
          }
        >
          {consoleCount}
        </span>
      )}
      {networkCount > 0 && (
        <span
          className={
            networkSevere
              ? 'inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-destructive/10 text-destructive border border-destructive/20'
              : 'inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-indigo-500/10 text-indigo-700 dark:text-indigo-400 border border-indigo-500/20'
          }
          title={
            networkSevere
              ? `Network: ${summary.network.severe} 5xx, ${networkCount - summary.network.severe} other`
              : `Network: ${networkCount} errors (4xx/failed)`
          }
        >
          {networkCount}
        </span>
      )}
    </div>
  )
}

function RowTrailing({ row }: { row: WorkflowRow }) {
  // Right-side text. The choices map cleanly to the four
  // "didn't-produce-a-duration" cases vs. the normal case:
  //   - 'blocked'  → label saying so (earlier failure cascaded)
  //   - 'not-run'  → '— not run' (member didn't execute at all)
  //   - 'skipped'  → 'skipped' (operator-chosen)
  //   - others     → formatted duration from the execution row
  if (row.displayStatus === 'blocked') {
    return (
      <span className="text-xs text-muted-foreground italic" title="Earlier step failed in this skip-rest workflow; downstream tests were not executed.">
        blocked
      </span>
    )
  }
  if (row.displayStatus === 'not-run') {
    return <span className="text-xs text-muted-foreground italic">— not run</span>
  }
  if (row.displayStatus === 'skipped') {
    return <span className="text-xs text-muted-foreground italic">skipped</span>
  }
  return (
    <span className="text-xs text-muted-foreground">
      {row.execution ? formatDuration(row.execution.durationMs) : ''}
    </span>
  )
}

/** Pick the row icon + color based on display status. `passed` →
 * green check, `failed/timedOut/interrupted` → red X, `blocked` →
 * red Ban (distinct from skipped — prerequisite cascaded), `skipped`
 * → muted minus (operator-chose), `not-run` (no execution) →
 * outline circle. */
function rowIcon(status: DisplayStatus) {
  switch (status) {
    case 'passed':
      return { Icon: CheckCircle2, cls: 'text-success' }
    case 'failed':
    case 'timedOut':
    case 'interrupted':
      return { Icon: XCircle, cls: 'text-destructive' }
    case 'blocked':
      return { Icon: Ban, cls: 'text-destructive/70' }
    case 'skipped':
      return { Icon: MinusCircle, cls: 'text-muted-foreground' }
    default:
      return { Icon: Circle, cls: 'text-muted-foreground' }
  }
}
