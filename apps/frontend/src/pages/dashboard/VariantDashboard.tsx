/**
 * `/workspaces/:wid/variants/:variantId/dashboard` — variant overview.
 *
 * Two source-of-truth points to keep straight:
 *   - `variantId` comes from the URL params (NOT from
 *     useAppContext.selectedVariantId). That's deliberate: the URL is
 *     the shareable identity, and a customer paste in Slack works.
 *   - Filter state (window, runType) lives in the URL search params
 *     so the link is fully shareable, including the chosen window.
 *
 * Reads: useTrends, useTriageOverview, useTriageBucket.
 * No writes — the dashboard is read-only.
 */
import { useMemo, useState, useEffect, useRef, type ReactNode } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import {
  Activity,
  GitCompare,
} from 'lucide-react'
import { Badge, Button, buttonVariants, SearchField, Select, ToggleButton, ToggleButtonGroup } from '@/components/ui'
import { DownloadPdfButton } from '@/components/DownloadPdfButton'
import { EmailPdfButton } from '@/components/EmailPdfButton'
import { useAppContext } from '@/hooks/useAppContext'
import { useWorkspacePath } from '@/hooks/useWorkspacePath'
import { runTypeDisplayLabel, testSuitesAPI } from '@/lib/api'
import { useTrends } from './hooks/useTrends'
import { useCoverage } from '@/hooks/useCoverage'
import { useIssueCoverageTrend } from './hooks/useIssueCoverageTrend'
import { useTriageOverview, useTriageBucket } from './hooks/useTriage'
import { SummaryCards } from './components/SummaryCards'
import { IssueCoverageCard } from './components/IssueCoverageCard'
import { IssueCoverageGapList } from './components/IssueCoverageGapList'
import {
  DEFECTS_COVERAGE_TOOLTIP,
  REQUIREMENTS_GAP_LABELS,
  DEFECTS_GAP_LABELS,
  gapRowIdeasQuery,
  sourcesQuery,
} from '@/lib/issueCoverage'
import { RunOutcomeGrid } from './components/RunOutcomeGrid'
import { TriageTabs } from './components/TriageTabs'
import { TriageTestList } from './components/TriageTestList'
import { formatRelativeTime } from '@/lib/utils'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import type {
  IssueCoverageRow,
  RunTypeFilter,
  TriageBucketKey,
  TriageBucketMeta,
  TriageEntry,
} from '@/types'

export default function VariantDashboard() {
  const tz = useUserTimezone()
  const params = useParams<{ workspaceId: string; variantId: string }>()
  const variantId = params.variantId
  const wp = useWorkspacePath()
  const { allVariants } = useAppContext()
  const [searchParams, setSearchParams] = useSearchParams()

  // Filters from URL search params (shareable).
  const window = searchParams.get('window') ?? '30d'
  const runTypeRaw = searchParams.get('runType')
  const runType: RunTypeFilter =
    runTypeRaw === 'all' || runTypeRaw === 'discovery' ? runTypeRaw : 'replay'
  const selectedRunId = searchParams.get('run') ?? undefined
  // Suite filter — URL-param, shareable like the
  // window/runType filters. `undefined` = all suites. A blank `?suite=`
  // normalizes to `undefined` so it doesn't fragment the query cache.
  const suite = searchParams.get('suite')?.trim() || undefined

  // Active triage tab — local state (UI affordance, not deeplinked
  // because the bucket meta is one-payload-away anyway).
  const [activeTab, setActiveTab] = useState<TriageBucketKey>('newFailures')
  // Test-name filter for the triage list — transient find-as-you-type,
  // local state (not deeplinked, unlike the suite/window filters).
  const [testSearch, setTestSearch] = useState('')

  // Resolve the variant's app id from context so the suite list can
  // use the variant-scoped suites API (server-side filtering).
  const variant = allVariants.find((v) => v.id === variantId)
  const applicationId = variant?.applicationId

  const suitesQuery = useQuery({
    queryKey: ['dashboard-suites', applicationId, variantId],
    queryFn: () => {
      if (!applicationId || !variantId) {
        throw new Error('dashboard-suites: applicationId and variantId required')
      }
      return testSuitesAPI.getByAppAndVariant(applicationId, variantId)
    },
    enabled: !!applicationId && !!variantId,
  })
  const suites = suitesQuery.data ?? []

  //  The automation-summary query + entry-point card retired
  // alongside the standalone Automation page. Trigger-rule management
  // now lives in a drawer on the parent App's Integrations tab; the
  // dashboard is read-only and no longer wears the configuration
  // affordance.

  const trendsQuery = useTrends(variantId, { window, runType, suite })
  const triageQuery = useTriageOverview(variantId, { window, runType, suite })
  // Every coverage number on the page, from one read: the Requirements
  // and Defects tiles, their gap lists, and the proposed tests scripted
  // line. A current-state read, not affected by the window/runType/suite
  // filters; only the trends ride the window picker.
  const coverageQuery = useCoverage(applicationId, variantId)
  const coverage = coverageQuery.data
  const coverageLoading = coverageQuery.isLoading || !applicationId
  const reqCoverageTrendQuery = useIssueCoverageTrend(variantId, { window, dimension: 'requirement' })
  const defectCoverageTrendQuery = useIssueCoverageTrend(variantId, { window, dimension: 'defect' })
  // Links out of the coverage tiles: a gap row opens the Proposed tab on
  // that row's proposed tests; an empty tile opens Sources there.
  const ideasHref = applicationId && variantId
    ? (row: IssueCoverageRow) => wp(`/tests?${gapRowIdeasQuery(row, applicationId, variantId)}`)
    : undefined
  const sourcesHref = applicationId && variantId
    ? wp(`/tests?${sourcesQuery(applicationId, variantId)}`)
    : undefined

  // Active bucket pagination — seeded from the overview payload.
  const triageInitial = useMemo(() => {
    const overview = triageQuery.data
    if (!overview) return null
    return {
      entries: overview.buckets[activeTab] ?? [],
      meta: overview.bucketMeta[activeTab] ?? { total: 0, returned: 0 },
    }
  }, [triageQuery.data, activeTab])
  const bucketState = useTriageBucket(variantId, activeTab, triageInitial, {
    window,
    runType,
    suite,
  })

  // Ref on the Triage section so the health badge in the page
  // header can scroll the user to the actionable list. Declared up
  // here (above all early-return branches) so the hook count stays
  // stable across renders — Rules of Hooks.
  const triageRef = useRef<HTMLDivElement | null>(null)

  // Auto-pick a non-empty tab on first load. Mirrors what clicking
  // the health badge does — same precedence (newFailures →
  // Persistent → Flaky) via the shared `pickAttentionFocus` helper,
  // with an `all` fallback for the rare variant that has only
  // skipped/resolved entries.
  useEffect(() => {
    if (!triageQuery.data) return
    if (activeTab !== 'newFailures') return
    const focus = pickAttentionFocus(triageQuery.data.bucketMeta)
    if (focus) {
      setActiveTab(focus.tab)
      return
    }
    if ((triageQuery.data.bucketMeta.all?.total ?? 0) > 0) {
      setActiveTab('all')
    }
    // Only run once per fresh data load; subsequent user-driven tab
    // changes are respected.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [triageQuery.data])

  if (!variantId) {
    return (
      <div className="p-8 text-sm text-muted-foreground">
        Missing variant id in URL.
      </div>
    )
  }
  const variantName = variant?.name

  function updateFilter(key: string, value: string | null) {
    const next = new URLSearchParams(searchParams)
    if (value === null || value === '') {
      next.delete(key)
    } else {
      next.set(key, value)
    }
    setSearchParams(next, { replace: true })
  }

  // PDF export URL — the server's PDF endpoint receives the dashboard's
  // current filters so the report's scope matches what's on screen.
  const pdfUrl = buildPdfUrl(variantId, { window, runType, suite })
  const emailPdfUrl = buildEmailPdfUrl(variantId, { window, runType, suite })

  // Loading state: trends defines the page skeleton, so wait on it.
  if (trendsQuery.isLoading) {
    return (
      <div className="space-y-6">
        <PageHeader variantName={variantName} />
        <p className="text-sm text-muted-foreground">Loading dashboard…</p>
      </div>
    )
  }
  if (trendsQuery.error || !trendsQuery.data) {
    return (
      <div className="space-y-6">
        <PageHeader variantName={variantName} />
        <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          Failed to load trends:{' '}
          {trendsQuery.error instanceof Error
            ? trendsQuery.error.message
            : 'Unknown error'}
        </div>
      </div>
    )
  }

  const trends = trendsQuery.data
  const runsInWindow = trends.runs.length

  const lastRunAgo =
    trends.runs[0] && formatRelativeTime(new Date(trends.runs[0].createdAt), tz)

  const healthBadge = computeHealthBadge(trends)
  // Hover text on both forms of the badge, so a user can see why it
  // says Healthy, Attention needed or Critical.
  const healthBadgeTitle = healthBadge ? healthBadgeHoverText(healthBadge) : undefined
  const attentionFocus = triageQuery.data?.bucketMeta
    ? pickAttentionFocus(triageQuery.data.bucketMeta)
    : null

  const onHealthBadgeClick = () => {
    if (attentionFocus) setActiveTab(attentionFocus.tab)
    triageRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
  // The badge is interactive only when there's actually something
  // to look at. Healthy variants (or the rare case where the trends-
  // based health flag disagrees with empty triage buckets) get the
  // static Badge so we don't pretend there's a destination.
  const badgeIsActionable =
    healthBadge !== null && healthBadge.variant !== 'statusOk' && attentionFocus !== null

  function buildRunHref(runId: string): string {
    return wp(`/variants/${variantId}/runs/${runId}`)
  }

  function buildTestHref(entry: TriageEntry): string | null {
    // If we know the run where this test first failed, anchor to it.
    if (entry.firstFailedRunId) {
      return buildRunHref(entry.firstFailedRunId)
    }
    // Otherwise, point at the latest run.
    if (trends.runs[0]) {
      return buildRunHref(trends.runs[0].runId)
    }
    return null
  }

  return (
    <div className="space-y-6">
      <PageHeader variantName={variantName}>
        <div className="flex items-center gap-4 mt-2 text-xs text-muted-foreground">
          {lastRunAgo && <span>last run {lastRunAgo}</span>}
          <span>{runsInWindow} runs in window</span>
          {healthBadge && (
            // `badgeIsActionable` already implies attentionFocus !== null —
            // typescript needs the inline assertion to narrow, but the
            // runtime guard is just badgeIsActionable.
            badgeIsActionable ? (
              <Button variant="bare"
                type="button"
                onPress={onHealthBadgeClick}
                aria-label={`${healthBadge.label}: ${attentionFocus!.label}. Jump to triage.`}
                title={healthBadgeTitle}
                className="cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-full"
              >
                <Badge variant={healthBadge.variant}>
                  {healthBadge.label} · {attentionFocus!.label}
                </Badge>
              </Button>
            ) : (
              <Badge variant={healthBadge.variant} title={healthBadgeTitle}>
                {healthBadge.label}
              </Badge>
            )
          )}
        </div>
      </PageHeader>

      {/* Filter pills + right-side action icons */}
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-1.5">
          <FilterPills
            label="Window"
            options={[
              { value: '7d', label: '7d' },
              { value: '30d', label: '30d' },
              { value: '90d', label: '90d' },
            ]}
            value={window}
            onChange={(v) => updateFilter('window', v)}
          />
          <div className="w-px h-5 bg-border" />
          <FilterPills
            label="Type"
            options={TYPE_FILTER_OPTIONS}
            value={runType}
            onChange={(v) => updateFilter('runType', v)}
          />
          {suites.length > 0 && (
            <>
              <div className="w-px h-5 bg-border" />
              <SuiteFilter
                suites={suites}
                value={suite ?? ''}
                onChange={(v) => updateFilter('suite', v || null)}
              />
            </>
          )}
        </div>
        <div className="flex items-center gap-2">
          {/* The in-header Automation entry-point is retired. Trigger
              rules now live on the parent App's Integrations tab via a
              drawer; the dashboard stays focused on its read-only
              role. */}
          <Link
            to={wp(`/variants/${variantId}/compare`)}
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            <GitCompare className="h-3.5 w-3.5 mr-1.5" />
            Compare runs
          </Link>
          <DownloadPdfButton
            url={pdfUrl}
            title="Save quality report as PDF"
          />
          <EmailPdfButton
            url={emailPdfUrl}
            title="Email me this quality report"
          />
        </div>
      </div>

      {/* The automation summary card is retired from the dashboard.
          The trigger-rules surface moved into the App Integrations tab's
          per-variant drawer; the dashboard is no longer the entry point. */}

      {/* The coverage tiles ride in the summary row right after Pass
          rate: Requirements covered (with "N of M proposed tests scripted" as
          its second line), then Defects covered. Their own loading /
          error / empty states keep them from blocking the dashboard.
          `|| !applicationId` treats the pre-resolve window as loading so
          a tile doesn't flash its error state on first render. */}
      <SummaryCards
        trends={trends}
        triage={triageQuery.data}
        extraTiles={[
          <IssueCoverageCard
            key="requirements-coverage"
            coverage={coverage?.requirements}
            isLoading={coverageLoading}
            isError={coverageQuery.isError}
            trendPoints={reqCoverageTrendQuery.data?.points}
            labels={REQUIREMENTS_GAP_LABELS}
            sourcesHref={sourcesHref}
            ideas={coverage
              ? { scripted: coverage.proposedTests.scripted, total: coverage.proposedTests.total }
              : undefined}
          />,
          <IssueCoverageCard
            key="defect-coverage"
            coverage={coverage?.defects}
            isLoading={coverageLoading}
            isError={coverageQuery.isError}
            trendPoints={defectCoverageTrendQuery.data?.points}
            label="Defects covered"
            labels={DEFECTS_GAP_LABELS}
            tooltip={DEFECTS_COVERAGE_TOOLTIP}
            sourcesHref={sourcesHref}
          />,
        ]}
      />

      {/* Coverage gap lists: the actionable breakdown behind each
          coverage tile, mixing document parts and imported issues. Each
          renders nothing until there is a requirement (or defect) of its
          kind. A row opens the Proposed tab filtered to its proposed tests.
          `|| !applicationId` treats the pre-resolve window as loading. */}
      <IssueCoverageGapList
        coverage={coverage?.requirements}
        isLoading={coverageLoading}
        isError={coverageQuery.isError}
        labels={REQUIREMENTS_GAP_LABELS}
        ideasHref={ideasHref}
      />
      <IssueCoverageGapList
        coverage={coverage?.defects}
        isLoading={coverageLoading}
        isError={coverageQuery.isError}
        labels={DEFECTS_GAP_LABELS}
        ideasHref={ideasHref}
      />

      {/* Run-outcome grid renders from the very first run — there's
          no statistical threshold for a per-run pass/fail log, so
          gating it behind ≥5 runs (the prior `isColdStart` branch)
          was hiding signal users have a right to see immediately.
          The grid's own empty state covers the 0-runs case; the
          Flaky tile in `SummaryCards` carries its own "needs ≥5
          runs" hint where the threshold genuinely matters. */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-xs text-muted-foreground px-1">
          <span>Run outcomes</span>
          <span>oldest left · newest right · click a cell to drill in</span>
        </div>
        <RunOutcomeGrid
          runs={trends.runs}
          selectedRunId={selectedRunId}
          buildRunHref={buildRunHref}
        />
      </div>

      {/* Triage section — always rendered (in cold-start mode the
          tab counts will likely all be 0 except 'all'; the empty
          states inside TriageTestList carry the messaging).
          Ref'd so the health badge in the page header can scroll
          the user here on click. `scroll-mt-16` offsets the fixed
          top nav (h-14) so the heading isn't tucked under it. */}
      <div ref={triageRef} className="space-y-3 scroll-mt-16">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold flex items-center gap-2">
            <Activity className="h-4 w-4" />
            Triage
          </h2>
          <SearchField
            value={testSearch}
            onChange={setTestSearch}
            placeholder="Filter tests by name…"
            aria-label="Filter triage tests by name"
            className="w-56"
            inputClassName="h-8 text-sm"
          />
        </div>
        {triageQuery.isLoading ? (
          <p className="text-sm text-muted-foreground">Loading triage…</p>
        ) : triageQuery.error || !triageQuery.data ? (
          <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
            Failed to load triage data.
          </div>
        ) : (
          <>
            <TriageTabs
              active={activeTab}
              bucketMeta={triageQuery.data.bucketMeta}
              onChange={setActiveTab}
            />
            <TriageTestList
              entries={bucketState.entries}
              meta={bucketState.meta}
              bucket={activeTab}
              isLoading={bucketState.isLoading}
              error={bucketState.error}
              onLoadMore={bucketState.loadMore}
              buildTestHref={buildTestHref}
              buildRunHref={buildRunHref}
              nameFilter={testSearch}
            />
          </>
        )}
      </div>
    </div>
  )
}

function buildPdfUrl(
  variantId: string,
  filters: { window: string; runType: RunTypeFilter; suite: string | undefined },
): string {
  return buildReportUrl(variantId, filters, 'download')
}

function buildEmailPdfUrl(
  variantId: string,
  filters: { window: string; runType: RunTypeFilter; suite: string | undefined },
): string {
  return buildReportUrl(variantId, filters, 'email')
}

function buildReportUrl(
  variantId: string,
  filters: { window: string; runType: RunTypeFilter; suite: string | undefined },
  mode: 'download' | 'email',
): string {
  const params = new URLSearchParams()
  if (filters.window) params.set('window', filters.window)
  if (filters.runType) params.set('runType', filters.runType)
  if (filters.suite) params.set('suite', filters.suite)
  const qs = params.toString()
  const path = mode === 'email'
    ? `/api/reports/variant/${variantId}/pdf/email`
    : `/api/reports/variant/${variantId}/pdf`
  return `${path}${qs ? `?${qs}` : ''}`
}

function PageHeader({
  variantName,
  children,
}: {
  variantName: string | undefined
  children?: ReactNode
}) {
  return (
    <div>
      <h1 className="text-2xl font-bold">
        {variantName ?? 'Variant dashboard'}
      </h1>
      <p className="text-sm text-muted-foreground mt-1">
        Regression health for this variant.
      </p>
      {children}
    </div>
  )
}

/** The Type filter's choices. The values are what the URL and the
 * server read; the labels are the run kinds' names everywhere else in
 * the app (`runTypeDisplayLabel`). Exported for tests. */
export const TYPE_FILTER_OPTIONS: { value: string; label: string }[] = [
  { value: 'replay', label: runTypeDisplayLabel('replay') },
  { value: 'discovery', label: runTypeDisplayLabel('discovery') },
  { value: 'all', label: 'All' },
]

interface FilterPillsProps {
  label: string
  options: { value: string; label: string }[]
  value: string
  onChange: (v: string) => void
}

function FilterPills({ label, options, value, onChange }: FilterPillsProps) {
  return (
    <div className="flex items-center gap-1 text-xs">
      <span className="text-muted-foreground mr-1">{label}:</span>
      <ToggleButtonGroup
        selectionMode="single"
        aria-label={label}
        value={value}
        onChange={onChange}
        className="flex items-center gap-1"
      >
        {options.map((opt) => (
          <ToggleButton
            key={opt.value}
            value={opt.value}
            className="px-2 py-1 rounded-md transition-colors text-muted-foreground hover:bg-muted data-[selected]:bg-primary data-[selected]:text-primary-foreground data-[selected]:hover:bg-primary"
          >
            {opt.label}
          </ToggleButton>
        ))}
      </ToggleButtonGroup>
    </div>
  )
}

/** Suite filter. A drop-down rather than pills —
 * a variant can carry many suites. Only rendered when the variant has
 * at least one suite (see the call site). */
function SuiteFilter({
  suites,
  value,
  onChange,
}: {
  suites: { id: string; name: string }[]
  value: string
  onChange: (v: string) => void
}) {
  return (
    <div className="flex items-center gap-1 text-xs">
      <span className="text-muted-foreground mr-1">Suite:</span>
      <Select
        value={value}
        onChange={(v) => onChange(v)}
        aria-label="Filter dashboard by test suite"
        options={[{ value: '', label: 'All suites' }, ...suites.map((s) => ({ value: s.id, label: s.name }))]}
        className="h-7 w-auto px-2 text-xs shadow-none"
      />
    </div>
  )
}

/** How many of the newest runs the health badge looks at. The hover
 * text's rule sentences name this number, so the two can't drift. */
const HEALTH_BADGE_RUNS = 5

/** The health badge, plus the numbers it was decided from, so the hover
 * text can show the user why it says what it says. */
export type HealthBadge = {
  variant: 'statusOk' | 'statusWarn' | 'statusBad'
  label: string
  /** How many runs it looked at: the newest five, or every run when the
   * window holds fewer. */
  runsChecked: number
  /** How many of those runs had a failed test. */
  runsWithFailures: number
  /** Their average pass rate in `[0, 1]`, unrounded. The badge decides
   * from this exact value. */
  avgPassRate: number
}

/**
 * Decide the health badge from the newest runs in the chosen window,
 * type and suite. Healthy when none of them had a failed test, Critical
 * when their average pass rate is below 50%, Attention needed otherwise.
 * The detailed PDF repeats this rule on the server (`computeHealth` in
 * the variant quality report), so a change here belongs there too.
 *
 * Exported for direct unit testing, with `healthBadgeHoverText`.
 */
export function computeHealthBadge(
  trends: { runs: { passRate: number; failed: number }[] },
): HealthBadge | null {
  if (trends.runs.length === 0) return null
  const recent = trends.runs.slice(0, HEALTH_BADGE_RUNS)
  const numbers = {
    runsChecked: recent.length,
    // `!== 0` rather than `> 0`, so a run counts here exactly when the
    // all-passing check below would have failed it.
    runsWithFailures: recent.filter((r) => r.failed !== 0).length,
    avgPassRate: recent.reduce((a, r) => a + r.passRate, 0) / recent.length,
  }
  if (numbers.runsWithFailures === 0) return { variant: 'statusOk', label: 'Healthy', ...numbers }
  if (numbers.avgPassRate < 0.5) return { variant: 'statusBad', label: 'Critical', ...numbers }
  return { variant: 'statusWarn', label: 'Attention needed', ...numbers }
}

/**
 * The badge's hover text: what the newest runs showed, then the rule.
 * For example: "Based on the last 5 runs: 2 had failed tests, and the 5
 * runs averaged a 64% pass rate. Healthy means none of the last 5 runs
 * had a failure. Critical means they averaged below 50%."
 *
 * The average is rounded down to a whole percent. The badge decides from
 * the exact average, so rounding down keeps the two in step: a 49.6%
 * average reads 49% beside a Critical badge, never 50%, and runs with a
 * failed test never read 100%.
 */
export function healthBadgeHoverText(health: HealthBadge): string {
  const rule =
    `Healthy means none of the last ${HEALTH_BADGE_RUNS} runs had a failure. ` +
    'Critical means they averaged below 50%.'
  return `${healthBadgeFindings(health)} ${rule}`
}

/** The hover text's first sentence. One run gets its own wording, since
 * "the last 1 runs" doesn't read. A Healthy badge leaves out the
 * average, which says nothing the rule needs. */
function healthBadgeFindings({ runsChecked, runsWithFailures, avgPassRate }: HealthBadge): string {
  const percent = wholePercentRoundedDown(avgPassRate)
  if (runsChecked === 1) {
    return runsWithFailures === 0
      ? 'Based on the last run: it had no failed tests.'
      : `Based on the last run: it had failed tests, and its pass rate was ${percent}%.`
  }
  const opening = `Based on the last ${runsChecked} runs:`
  if (runsWithFailures === 0) return `${opening} none had failed tests.`
  return `${opening} ${runsWithFailures} had failed tests, and the ${runsChecked} runs averaged ${articleBefore(percent)} ${percent}% pass rate.`
}

/** "a" or "an" before a whole percent, by how the number is said aloud:
 * an 8%, an 11%, an 18%, an 80% through an 89%, and a for the rest. */
function articleBefore(percent: number): 'a' | 'an' {
  const saidWithAVowel = percent === 8 || percent === 11 || percent === 18 || (percent >= 80 && percent <= 89)
  return saidWithAVowel ? 'an' : 'a'
}

/** A rate in `[0, 1]` as a whole percent, rounded down.
 *
 * Floating-point leftovers are absorbed first: 0.7 + 0.6 adds up to just
 * under 1.3, and a bare round-down would turn the 65% average of those
 * two runs into 64%. Only a value within a billionth of a percent of a
 * whole number counts as that number. That is far wider than the
 * arithmetic's own error (about a ten-trillionth here) and far narrower
 * than a real average gets to a whole percent: two runs passing
 * 1001 of 2001 and 999 of 1999 tests average 49.99999%, which must still
 * read 49% beside a Critical badge. */
function wholePercentRoundedDown(rate: number): number {
  const percent = rate * 100
  const nearest = Math.round(percent)
  return Math.abs(percent - nearest) < 1e-9 ? nearest : Math.floor(percent)
}

/**
 * Decide what the user's attention should actually go to, given the
 * current triage bucket counts. Priority: New Failures → Persistent
 * Failures → Flaky. Returns null when every actionable bucket is
 * empty (which on a non-healthy variant shouldn't happen, but the
 * trends-based health-badge and the triage-partition can disagree
 * at edges — defense-in-depth).
 *
 * Exported for direct unit testing alongside computeHealthBadge.
 */
export type AttentionFocus = {
  tab: 'newFailures' | 'persistentFailures' | 'flaky'
  count: number
  /** Pre-formatted text fragment to append to the badge label, e.g.
   * "3 new failures" or "1 flaky". */
  label: string
}
export function pickAttentionFocus(
  bucketMeta: Record<TriageBucketKey, TriageBucketMeta>,
): AttentionFocus | null {
  const plural = (n: number, singular: string, pluralForm: string) =>
    n === 1 ? singular : pluralForm
  const newF = bucketMeta.newFailures?.total ?? 0
  if (newF > 0) {
    return {
      tab: 'newFailures',
      count: newF,
      label: `${newF} ${plural(newF, 'new failure', 'new failures')}`,
    }
  }
  const persistent = bucketMeta.persistentFailures?.total ?? 0
  if (persistent > 0) {
    return {
      tab: 'persistentFailures',
      count: persistent,
      label: `${persistent} ${plural(persistent, 'persistent failure', 'persistent failures')}`,
    }
  }
  const flaky = bucketMeta.flaky?.total ?? 0
  if (flaky > 0) {
    return { tab: 'flaky', count: flaky, label: `${flaky} flaky` }
  }
  return null
}
