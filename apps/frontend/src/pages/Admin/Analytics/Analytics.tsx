/**
 * Analytics — cross-run BI dashboard surface (on the admin tier at
 * `/admin/analytics`).
 *
 * Layout:
 *
 *   1. **Always visible at top** — page heading + FilterBar +
 *      KPI strip. Per-tab `supportedDims` controls which FilterBar
 *      pickers render while the operator is on a tab whose chart
 *      doesn't honor a given dim. URL state survives the hide.
 *   2. **Tabs** — themed bundles. Lazily renders only the active
 *      tab's content. Each tab declares its `supportedDims`:
 *        - Quality: full (org, ws, app, variant, testCase, dateRange)
 *        - Cost: full
 *        - Activity: full
 *        - Memory: full
 *        - Models: full minus testCase (runScore keys on testName,
 *          not testCaseId — accurate per-test scoping needs a
 *          follow-up join).
 *      Run-id is its own dim, always available, path-redirects on
 *      submit.
 *
 * **Authorization.** The `/admin/analytics` route is gated by
 * `<RequireSuperadmin>` upstream (App.tsx) and `/api/admin/bi/*` /
 * `/api/admin/bi-pickers/*` are gated by `requireSuperadmin` on the
 * server. No per-component permission check is needed.
 *
 * **Scope.** The `scope` prop describes whether this render is
 * cross-org (`{ orgId: null }`) or scoped to a single org (the
 * future per-customer view). Default is `{ orgId: null }`. The prop
 * threads through `<AnalyticsScopeProvider>` to FilterBar which
 * branches its dropdown set accordingly.
 */
import { useCallback, useMemo } from 'react'
import { useSearchParams } from 'react-router-dom'
import { ToolCallsByAgentChart } from '@/components/bi/ToolCallsByAgentChart'
import { CostByAgentChart } from '@/components/bi/CostByAgentChart'
import { TokensByModelChart } from '@/components/bi/TokensByModelChart'
import { KpiStrip } from '@/components/bi/KpiStrip'
import { QualitySection } from '@/components/bi/QualitySection'
import { PlanQualitySection } from '@/components/bi/PlanQualitySection'
import { HealQualitySection } from '@/components/bi/HealQualitySection'
import { CandidateQualitySection } from '@/components/bi/CandidateQualitySection'
import { QualityTabPanel } from '@/components/bi/qualityReport/QualityTabPanel'
import { TestQualityReport } from '@/components/bi/qualityReport/TestQualityReport'
import { PlanQualityReport } from '@/components/bi/qualityReport/PlanQualityReport'
import { HealQualityReport } from '@/components/bi/qualityReport/HealQualityReport'
import { CandidateQualityReport } from '@/components/bi/qualityReport/CandidateQualityReport'
import { TestCostTable } from '@/components/bi/qualityReport/TestCostTable'
import { HintEfficacyReport } from '@/components/bi/efficacyReport/HintEfficacyReport'
import { EfficiencySection } from '@/components/bi/EfficiencySection'
import { ActivitySection } from '@/components/bi/ActivitySection'
import { AgentMemorySection } from '@/components/bi/AgentMemorySection'
import { ModelComparisonSection } from '@/components/bi/ModelComparisonSection'
import { FilterBar, ALL_DIMS, type SupportedDim } from '@/components/bi/FilterBar'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui'
import { Drawer, DrawerContent, DrawerHeader, DrawerBody } from '@/components/ui/drawer'
import { AnalyticsScopeProvider, type AnalyticsScope } from '@/components/bi/scope'
import { RunDrillDownContent } from './AnalyticsRunDrillDown'
import type { BiFilter } from '@/lib/api'

interface Props {
  scope?: AnalyticsScope
}

/**
 * CQI is the default tab: candidate proposal is the FIRST
 * stage of the pipeline (proposal → plan → generate → heal), and a bad
 * proposal is the upstream cause of most bad tests — so it is where an
 * operator asking "is this working" should land. It is also the leftmost
 * tab, so the default agrees with the visual order. (Superseded plan-quality,
 * which held this role while planning was the earliest surfaced stage.)
 */
export const DEFAULT_TAB: TabId = 'candidate-quality'

const TAB_IDS: readonly TabId[] = [
  'candidate-quality',
  'quality',
  'plan-quality',
  'heal-quality',
  'hint-efficacy',
  'cost',
  'activity',
  'memory',
  'models',
]

/**
 * Resolve the `?tab=` param to a tab.
 *
 * Pulled out of the component so the URL contract can be tested without
 * mounting the whole dashboard: absent falls back to the default, an
 * unrecognized value falls back rather than rendering an empty panel, and a
 * link someone bookmarked to a real tab still opens that tab.
 */
export function resolveTabId(raw: string | null): TabId {
  if (raw === null) return DEFAULT_TAB
  return TAB_IDS.includes(raw as TabId) ? (raw as TabId) : DEFAULT_TAB
}

type TabId =
  | 'candidate-quality'
  | 'quality'
  | 'plan-quality'
  | 'heal-quality'
  | 'hint-efficacy'
  | 'cost'
  | 'activity'
  | 'memory'
  | 'models'

/** Per-tab dimension allowlists. `ALL_DIMS` for the full set; Models
 * subtracts testCase (its scores key on testName, not testCaseId).
 * Plan quality follows the same pattern as Models — RunPlanScore
 * keys at the run+plan grain, not test case, so testCase filter
 * doesn't narrow PQI charts. Same exclusion applies. */
const TAB_SUPPORTED_DIMS: Record<TabId, ReadonlySet<SupportedDim>> = {
  // CQI keys on (proposalId, candidateOrdinal) and is scored at proposal
  // time, not in a run. It carries no testCaseId, and there is no run type
  // or in-run agent — so testCase / runType / agent don't narrow it. The
  // Model filter DOES apply: `producedByModel` is stamped on each row.
  'candidate-quality': new Set<SupportedDim>(
    [...ALL_DIMS].filter(d => d !== 'testCase' && d !== 'runType' && d !== 'agent'),
  ),
  quality: ALL_DIMS,
  'plan-quality': new Set<SupportedDim>(
    [...ALL_DIMS].filter(d => d !== 'testCase'),
  ),
  // Heal quality keys on (run, testName) like Test quality —
  // RunHealScore carries no testCaseId, so the testCase dim doesn't
  // narrow the report (same exclusion as Models / Plan quality).
  'heal-quality': new Set<SupportedDim>(
    [...ALL_DIMS].filter(d => d !== 'testCase'),
  ),
  // Hint efficacy — the hint corpus is scoped at the
  // org/workspace/app/variant grain. A hint carries no testCaseId
  // and the efficacy counters are lifetime totals (no date window),
  // so testCase and the date-range pickers don't narrow it. It is NOT
  // RunMetrics-backed, so the run/agent/model filters don't apply
  // either.
  'hint-efficacy': new Set<SupportedDim>(
    [...ALL_DIMS].filter(
      d => d !== 'testCase' && d !== 'dateRange'
        && d !== 'runType' && d !== 'agent' && d !== 'model',
    ),
  ),
  cost: ALL_DIMS,
  activity: ALL_DIMS,
  memory: ALL_DIMS,
  models: new Set<SupportedDim>(
    // 'agent' excluded: the Model comparison section owns its own agent
    // selector (`?modelAgent=`), so a dashboard-level `agent` filter here
    // would be a redundant second control — and a stray `?agent=` would
    // serialize into the model-comparison request as a duplicate `agent`
    // param. testCase excluded because scores key on testName, not
    // testCaseId. 'model' excluded: the leaderboard's whole job is
    // to COMPARE models, so narrowing to one is meaningless — the Model
    // picker is hidden here. The selected value stays in filter state (it's
    // not cleared), so it's restored on return to a quality tab.
    [...ALL_DIMS].filter(d => d !== 'testCase' && d !== 'agent' && d !== 'model'),
  ),
}

/** Parse filter state from URL query params. Extended to
 * cover `orgId / workspaceId / from / to`. */
function parseFilterFromSearchParams(params: URLSearchParams): BiFilter {
  const filter: BiFilter = {}
  const orgId = params.get('orgId')
  if (orgId) filter.orgId = orgId
  const workspaceId = params.get('workspaceId')
  if (workspaceId) filter.workspaceId = workspaceId
  const appId = params.get('appId')
  if (appId) filter.applicationId = appId
  const variantId = params.get('variantId')
  if (variantId) filter.variantId = variantId
  const testCaseId = params.get('testCaseId')
  if (testCaseId) filter.testCaseId = testCaseId
  const from = params.get('from')
  if (from) filter.from = from
  const to = params.get('to')
  if (to) filter.to = to
  // sinceDays only applies when neither side of the custom range is
  // set — symmetric with `applyFilterToSearchParams`'s `from || to`
  // guard so the parse → serialize round trip stays stable.
  if (!from && !to) {
    const rawSince = params.get('sinceDays')
    filter.sinceDays = rawSince === null ? 30 : Math.max(1, parseInt(rawSince, 10) || 30)
  }
  // Run/agent/model filters.
  const runType = params.get('runType')
  if (runType === 'discovery' || runType === 'discovery_resume' || runType === 'replay') {
    filter.runType = runType
  }
  const agent = params.get('agent')
  if (agent) filter.agent = agent
  const modelSpec = params.get('modelSpec')
  if (modelSpec) filter.modelSpec = modelSpec
  return filter
}

function applyFilterToSearchParams(
  current: URLSearchParams,
  next: BiFilter,
): URLSearchParams {
  const out = new URLSearchParams(current)
  // Helper: set when truthy, drop otherwise.
  const setOrDrop = (key: string, value: string | undefined) => {
    if (value) out.set(key, value)
    else out.delete(key)
  }
  setOrDrop('orgId', next.orgId)
  setOrDrop('workspaceId', next.workspaceId)
  setOrDrop('appId', next.applicationId)
  setOrDrop('variantId', next.variantId)
  setOrDrop('testCaseId', next.testCaseId)
  setOrDrop('from', next.from)
  setOrDrop('to', next.to)
  // sinceDays drops when from/to are set OR when it equals the
  // default 30 (keeps the URL clean for the common case).
  if (next.from || next.to) {
    out.delete('sinceDays')
  } else if (next.sinceDays && next.sinceDays !== 30) {
    out.set('sinceDays', String(next.sinceDays))
  } else {
    out.delete('sinceDays')
  }
  // Run/agent/model filters.
  setOrDrop('runType', next.runType)
  setOrDrop('agent', next.agent)
  setOrDrop('modelSpec', next.modelSpec)
  return out
}

export default function Analytics({ scope = { orgId: null } }: Props) {
  const [searchParams, setSearchParams] = useSearchParams()
  const filter = useMemo(() => parseFilterFromSearchParams(searchParams), [searchParams])
  const setFilter = useCallback(
    (next: BiFilter) => {
      setSearchParams(
        (prev) => applyFilterToSearchParams(prev, next),
        { replace: true },
      )
    },
    [setSearchParams],
  )

  // Tab state lives in the URL alongside the filter state — refresh
  // and back/forward both restore the operator's last tab.
  const activeTab: TabId = resolveTabId(searchParams.get('tab'))
  const setActiveTab = useCallback(
    (next: TabId) => {
      setSearchParams(
        (prev) => {
          const out = new URLSearchParams(prev)
          // Default tab drops from URL to keep the common case clean.
          if (next === DEFAULT_TAB) out.delete('tab')
          else out.set('tab', next)
          return out
        },
        { replace: true },
      )
    },
    [setSearchParams],
  )
  const supportedDims = TAB_SUPPORTED_DIMS[activeTab]
  // The Model filter is row-level on the score-based quality tabs
  // ("rows produced by this model") and run-level on the usage charts
  // ("runs that used this model"); drives the picker's tooltip.
  const modelScope: 'row' | 'run' =
    activeTab === 'quality' ||
    activeTab === 'plan-quality' ||
    activeTab === 'heal-quality' ||
    activeTab === 'candidate-quality'
      ? 'row'
      : 'run'

  // Per-run drill-down lives in a right Drawer hosted by the `?run=<id>`
  // URL param — replacing the old standalone
  // `/admin/analytics/runs/:runId` page whose back arrow dropped the
  // operator's filters. Opening/closing only touches `run`; every other
  // filter + tab param is left untouched, so the dashboard underneath
  // keeps its exact state. Pushed (not replaced) into history so the
  // browser Back button closes the drawer.
  const openRunId = searchParams.get('run')
  const openRun = useCallback(
    (runId: string) => {
      setSearchParams(
        (prev) => {
          const out = new URLSearchParams(prev)
          out.set('run', runId)
          return out
        },
        { replace: false },
      )
    },
    [setSearchParams],
  )
  const closeRun = useCallback(() => {
    setSearchParams(
      (prev) => {
        const out = new URLSearchParams(prev)
        out.delete('run')
        return out
      },
      { replace: false },
    )
  }, [setSearchParams])

  return (
    <AnalyticsScopeProvider scope={scope}>
      <div>
        <div className="mb-4">
          <h1 className="text-2xl font-bold">Analytics</h1>
          <p className="text-sm text-muted-foreground">
            {scope.orgId === null
              ? 'Cross-org aggregates. Filter by organization → workspace → application → variant → test case, and pick a time window or custom range.'
              : 'Cross-run aggregates from the BI store. Filter to scope to an application or variant.'}
          </p>
        </div>

        <FilterBar filter={filter} onChange={setFilter} supportedDims={supportedDims} onOpenRun={openRun} modelScope={modelScope} />

        {/* At a glance — always visible above the tab strip so the
            headline numbers stay grounded as the user moves between
            themed sections below. */}
        <KpiStrip filter={filter} />

        <Tabs
          // Controlled — `value` + `onValueChange` drive the tab
          // state through `useSearchParams`. `defaultValue` is the
          // Tabs primitive's required prop for first-render before
          // it sees `value`; supply the same default as a no-op fall-
          // back, which avoids a conflict
          // between "controlled" and "uncontrolled" semantics.)
          defaultValue={activeTab}
          value={activeTab}
          onValueChange={(v) => setActiveTab(v as TabId)}
          className="mt-6"
        >
          <TabsList>
            {/* Tab order mirrors pipeline order — proposal → plan →
                generate → heal. Proposal quality (the CQI metric, over the
                candidate/proposed tests) is the first stage, so it sits
                leftmost and is the default. Plan happens
                before generation, so Plan quality sits left of Generation
                quality. Labels are the tab category; the metrics keep their
                acronyms (CQI / PQI / TQI / HQI). */}
            <TabsTrigger value="candidate-quality">Proposal quality</TabsTrigger>
            <TabsTrigger value="plan-quality">Plan quality</TabsTrigger>
            <TabsTrigger value="quality">Generation quality</TabsTrigger>
            {/* Heal quality — pipeline order is plan → generate
                → heal, so it sits right of Generation quality. Charts +
                table tabs via QualityTabPanel, matching the Plan +
                Generation surfaces (the original 'table-only' constraint
                was retired when HealQualitySection landed). */}
            <TabsTrigger value="heal-quality">Heal quality</TabsTrigger>
            {/* Hint efficacy — the closed-loop view of
                whether RAG hints actually help heals. Sits right of
                Heal quality: it is downstream of the heal pipeline
                that produces its counters. Table + rollup, no charts. */}
            <TabsTrigger value="hint-efficacy">Hint efficacy</TabsTrigger>
            <TabsTrigger value="cost">Cost</TabsTrigger>
            <TabsTrigger value="activity">Activity</TabsTrigger>
            <TabsTrigger value="memory">Agent Memory</TabsTrigger>
            <TabsTrigger value="models">Model Leaderboard</TabsTrigger>
          </TabsList>

          <TabsContent value="candidate-quality">
            <QualityTabPanel
              renderCharts={() => <CandidateQualitySection filter={filter} />}
              renderTable={() => <CandidateQualityReport filter={filter} />}
            />
          </TabsContent>

          <TabsContent value="plan-quality">
            <QualityTabPanel
              renderCharts={() => <PlanQualitySection filter={filter} />}
              renderTable={() => <PlanQualityReport filter={filter} />}
            />
          </TabsContent>

          <TabsContent value="quality">
            <QualityTabPanel
              renderCharts={() => <QualitySection filter={filter} />}
              renderTable={() => <TestQualityReport filter={filter} />}
            />
          </TabsContent>

          <TabsContent value="heal-quality">
            <QualityTabPanel
              renderCharts={() => <HealQualitySection filter={filter} />}
              renderTable={() => <HealQualityReport filter={filter} />}
            />
          </TabsContent>

          <TabsContent value="hint-efficacy">
            <HintEfficacyReport filter={filter} />
          </TabsContent>

          {/* Cost — one tab, two lenses. "By run" is the existing
              per-run, by-agent charts, unchanged; "By test" is the per-test
              all-stages cost table. Reuses QualityTabPanel with relabeled
              slots. */}
          <TabsContent value="cost">
            <QualityTabPanel
              chartsLabel="By run"
              tableLabel="By test"
              renderCharts={() => (
                <>
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    <CostByAgentChart filter={filter} />
                    <div className="lg:col-span-2">
                      <TokensByModelChart filter={filter} />
                    </div>
                  </div>
                  <div className="mt-4">
                    <EfficiencySection filter={filter} />
                  </div>
                </>
              )}
              renderTable={() => <TestCostTable filter={filter} />}
            />
          </TabsContent>

          <TabsContent value="activity">
            <div className="grid grid-cols-1 gap-4 mb-4">
              <ToolCallsByAgentChart filter={filter} />
            </div>
            <ActivitySection filter={filter} />
          </TabsContent>

          <TabsContent value="memory">
            <AgentMemorySection filter={filter} />
          </TabsContent>

          <TabsContent value="models">
            <ModelComparisonSection filter={filter} />
          </TabsContent>
        </Tabs>
      </div>

      {/* Per-run drill-down — a right Drawer over the dashboard, opened
          from the Run picker (or a deep-linked `?run=`). Wider than the
          default 540px (62vw, capped) because the run detail carries
          three quality radars side by side — matches the bound mockup. */}
      <Drawer open={Boolean(openRunId)} onOpenChange={(o) => { if (!o) closeRun() }}>
        <DrawerContent
          className="w-full sm:w-[62vw] max-w-[1100px]"
          ariaLabel="Run analytics"
        >
          <DrawerHeader
            title="Run analytics"
            subtitle={openRunId && <span className="font-mono">{openRunId}</span>}
          />
          <DrawerBody>
            {openRunId && <RunDrillDownContent runId={openRunId} />}
          </DrawerBody>
        </DrawerContent>
      </Drawer>
    </AnalyticsScopeProvider>
  )
}
