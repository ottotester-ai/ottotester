/**
 * Filter bar for the Analytics page.
 *
 * **Cross-org mode (admin tier)** — the mount today at
 * `/admin/analytics`. Renders a cascade of admin-tier picker
 * endpoints: org → workspace → app → variant → typeahead test case.
 * Each level fetches lazily; clearing a parent clears every child.
 * Plus a date-range picker (preset chips + custom from/to) and an
 * optional run-id input that path-redirects to the existing drill-
 * down.
 *
 * **Single-org mode** — reserved for the future per-customer mount.
 * Hides the org picker (scope is locked) but otherwise reuses the
 * same cascade against the same admin endpoints. Not mounted today.
 *
 * **Per-tab visibility** — `supportedDims` (when supplied) gates
 * which pickers render. Dims set in the URL but unsupported by the
 * active tab persist (URL state isn't lost on tab switch), they're
 * just hidden until the operator moves to a tab that supports them.
 * `null` / omitted = render everything (full FilterBar).
 *
 * Filter state lives in `useSearchParams` upstream (Analytics.tsx).
 * This component is controlled — every `onChange` is bidirectional
 * with the URL.
 */
import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Combobox, Select } from '@/components/ui'
import { useAnalyticsScope } from './scope'
import {
  adminBiPickersAPI,
  adminOrgsAPI,
  runTypeDisplayLabel,
  type BiFilter,
} from '@/lib/api'
import { formatRelativeTime } from '@/lib/utils'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { DateRangePicker } from './DateRangePicker'

/** Dimensions a tab can declare it supports. FilterBar hides pickers
 * for dims absent from the set. `null` (or omitted) renders every
 * dim. */
export type SupportedDim =
  | 'org'
  | 'workspace'
  | 'application'
  | 'variant'
  | 'testCase'
  | 'dateRange'
  | 'runType'
  | 'agent'
  | 'model'
  | 'runId'

export const ALL_DIMS: ReadonlySet<SupportedDim> = new Set([
  'org', 'workspace', 'application', 'variant', 'testCase', 'dateRange',
  'runType', 'agent', 'model', 'runId',
])

interface Props {
  filter: BiFilter
  onChange: (next: BiFilter) => void
  /** Per-tab dim allowlist. Pass null/omit to render every dim.  */
  supportedDims?: ReadonlySet<SupportedDim> | null
  /** Open a run's drill-down. The host (Analytics.tsx) wires this into
   * the `?run=<id>` URL param so the drill-down slides in as a right
   * Drawer over the dashboard — no navigation away, filters
   * stay put. */
  onOpenRun?: (runId: string) => void
  /** What the Model filter means on the active tab: `'row'` on the
   * quality tabs ("rows produced by this model"), `'run'` on the usage
   * charts ("runs that used this model"). Drives the picker's tooltip so
   * the tab-dependent meaning is discoverable. Defaults to `'run'`. */
  modelScope?: 'row' | 'run'
}

export function FilterBar({ filter, onChange, supportedDims = null, onOpenRun, modelScope = 'run' }: Props) {
  const scope = useAnalyticsScope()
  const crossOrg = scope === null || scope.orgId === null

  // Dims the current tab supports. `null` = render everything.
  const renders = (dim: SupportedDim): boolean =>
    supportedDims === null || supportedDims.has(dim)

  return (
    <div className="flex flex-wrap items-end gap-3 mb-4">
      {crossOrg && renders('org') && (
        <OrgPicker filter={filter} onChange={onChange} />
      )}
      {renders('workspace') && filter.orgId && (
        <WorkspacePicker filter={filter} onChange={onChange} />
      )}
      {renders('application') && (filter.workspaceId || filter.orgId) && (
        <ApplicationPicker filter={filter} onChange={onChange} />
      )}
      {renders('variant') && filter.applicationId && (
        <VariantPicker filter={filter} onChange={onChange} />
      )}
      {renders('testCase') && filter.variantId && (
        <TestCasePickerTypeahead filter={filter} onChange={onChange} />
      )}
      {renders('dateRange') && (
        <DateRangePicker filter={filter} onChange={onChange} />
      )}
      {renders('runType') && (
        <RunTypePicker filter={filter} onChange={onChange} />
      )}
      {renders('agent') && (
        <AgentPicker filter={filter} onChange={onChange} />
      )}
      {renders('model') && (
        <ModelPicker filter={filter} onChange={onChange} scope={modelScope} />
      )}
      {renders('runId') && (
        <RunPicker filter={filter} onOpenRun={onOpenRun} />
      )}
    </div>
  )
}

// ── Run / agent / model filters — WHERE-narrow the run set ──

// The values are the encoded filter the server decodes; the labels are
// the run kinds' names everywhere else in the app (`runTypeDisplayLabel`).
// "Resumed" is a run started by Resume Tests.
const RUN_TYPE_OPTIONS = [
  { value: '', label: 'All run types' },
  { value: 'discovery', label: runTypeDisplayLabel('discovery') },
  { value: 'discovery_resume', label: `${runTypeDisplayLabel('discovery')} (resumed)` },
  { value: 'replay', label: runTypeDisplayLabel('replay') },
]

function RunTypePicker({ filter, onChange }: Props) {
  return (
    <div className="flex flex-col gap-1">
      <Select
        label="Run type"
        labelClassName="mb-1 font-normal text-xs text-muted-foreground"
        value={filter.runType ?? ''}
        options={RUN_TYPE_OPTIONS}
        onChange={v =>
          onChange({ ...filter, runType: (v || undefined) as BiFilter['runType'] })
        }
      />
    </div>
  )
}

/** The five agents that fire inside a run (scanner + proposer run
 * out-of-run and aren't in the run-grained data). */
const AGENT_OPTIONS = [
  { value: '', label: 'All agents' },
  { value: 'planner', label: 'Planner' },
  { value: 'generator', label: 'Generator' },
  { value: 'healer', label: 'Healer' },
  { value: 'extractor', label: 'Extractor' },
  { value: 'auditor', label: 'Auditor' },
]

function AgentPicker({ filter, onChange }: Props) {
  return (
    <div className="flex flex-col gap-1">
      <Select
        label="Agent"
        labelClassName="mb-1 font-normal text-xs text-muted-foreground"
        value={filter.agent ?? ''}
        options={AGENT_OPTIONS}
        onChange={v => onChange({ ...filter, agent: v || undefined })}
      />
    </div>
  )
}

/** Model picker. Options are the distinct specs that actually appear in
 * the scoped data — fetched with every active filter EXCEPT `modelSpec`
 * itself, so picking a model never collapses its own dropdown. */
function ModelPicker({ filter, onChange, scope = 'run' }: Props & { scope?: 'row' | 'run' }) {
  // The Model filter means different things per tab; the tooltip
  // makes that discoverable so moving between tabs isn't misleading.
  const tip =
    scope === 'row'
      ? 'Filters to the tests, plans, or heals produced by this model.'
      : 'Filters to runs that used this model.'
  const modelsQuery = useQuery({
    queryKey: [
      'admin-bi-pickers', 'models',
      filter.orgId, filter.workspaceId, filter.applicationId, filter.variantId,
      filter.from, filter.to, filter.sinceDays, filter.runType, filter.agent,
    ],
    queryFn: () => adminBiPickersAPI.listModels({
      orgId: filter.orgId,
      workspaceId: filter.workspaceId,
      applicationId: filter.applicationId,
      variantId: filter.variantId,
      from: filter.from,
      to: filter.to,
      sinceDays: filter.sinceDays,
      runType: filter.runType,
      agent: filter.agent,
    }),
  })
  const options = [
    { value: '', label: 'All models' },
    ...(modelsQuery.data ?? []).map(m => ({ value: m, label: m })),
  ]
  return (
    <div className="flex flex-col gap-1" title={tip}>
      <Select
        label="Model"
        labelClassName="mb-1 font-normal text-xs text-muted-foreground"
        value={filter.modelSpec ?? ''}
        options={options}
        onChange={v => onChange({ ...filter, modelSpec: v || undefined })}
      />
    </div>
  )
}

// ── Pickers ────────────────────────────────────────────────────────

function OrgPicker({ filter, onChange }: Props) {
  const orgsQuery = useQuery({
    queryKey: ['admin-orgs', 'picker'],
    queryFn: () => adminOrgsAPI.list(),
  })
  const options = [
    { value: '', label: 'All organizations' },
    ...(orgsQuery.data ?? []).map(o => ({
      value: o.id,
      label: `${o.name}${o.workspaceCount > 1 ? ` (${o.workspaceCount} workspaces)` : ''}`,
    })),
  ]
  return (
    <div className="flex flex-col gap-1">
      <Select
        label="Organization"
        labelClassName="mb-1 font-normal text-xs text-muted-foreground"
        value={filter.orgId ?? ''}
        options={options}
        onChange={v => {
          // Clear every narrower scope when org changes — stale child
          // ids would filter to zero rows.
          onChange({
            ...filter,
            orgId: v || undefined,
            workspaceId: undefined,
            applicationId: undefined,
            variantId: undefined,
            testCaseId: undefined,
          })
        }}
      />
    </div>
  )
}

function WorkspacePicker({ filter, onChange }: Props) {
  const workspacesQuery = useQuery({
    queryKey: ['admin-bi-pickers', 'workspaces', filter.orgId],
    queryFn: () => adminBiPickersAPI.listWorkspaces(filter.orgId!),
    enabled: !!filter.orgId,
  })
  const options = [
    { value: '', label: 'All workspaces' },
    ...(workspacesQuery.data ?? []).map(w => ({ value: w.id, label: w.name })),
  ]
  return (
    <div className="flex flex-col gap-1">
      <Select
        label="Workspace"
        labelClassName="mb-1 font-normal text-xs text-muted-foreground"
        value={filter.workspaceId ?? ''}
        options={options}
        onChange={v => {
          onChange({
            ...filter,
            workspaceId: v || undefined,
            applicationId: undefined,
            variantId: undefined,
            testCaseId: undefined,
          })
        }}
      />
    </div>
  )
}

function ApplicationPicker({ filter, onChange }: Props) {
  const appsQuery = useQuery({
    queryKey: ['admin-bi-pickers', 'apps', filter.workspaceId, filter.orgId],
    queryFn: () => adminBiPickersAPI.listApplications({
      workspaceId: filter.workspaceId,
      orgId: filter.workspaceId ? undefined : filter.orgId,
    }),
    enabled: !!(filter.workspaceId || filter.orgId),
  })
  const options = [
    { value: '', label: 'All applications' },
    ...(appsQuery.data ?? []).map(a => ({ value: a.id, label: a.name })),
  ]
  return (
    <div className="flex flex-col gap-1">
      <Select
        label="Application"
        labelClassName="mb-1 font-normal text-xs text-muted-foreground"
        value={filter.applicationId ?? ''}
        options={options}
        onChange={v => {
          onChange({
            ...filter,
            applicationId: v || undefined,
            variantId: undefined,
            testCaseId: undefined,
          })
        }}
      />
    </div>
  )
}

function VariantPicker({ filter, onChange }: Props) {
  const variantsQuery = useQuery({
    queryKey: ['admin-bi-pickers', 'variants', filter.applicationId],
    queryFn: () => adminBiPickersAPI.listVariants(filter.applicationId!),
    enabled: !!filter.applicationId,
  })
  const options = [
    { value: '', label: 'All variants' },
    ...(variantsQuery.data ?? []).map(v => ({ value: v.id, label: v.name })),
  ]
  return (
    <div className="flex flex-col gap-1">
      <Select
        label="Variant"
        labelClassName="mb-1 font-normal text-xs text-muted-foreground"
        value={filter.variantId ?? ''}
        options={options}
        onChange={v => {
          onChange({
            ...filter,
            variantId: v || undefined,
            testCaseId: undefined,
          })
        }}
      />
    </div>
  )
}

/** Typeahead test-case picker, on the shared `Combobox`: the arrow keys
 * move through the list and Enter picks. An empty box shows the first 50
 * alphabetically. The chosen case's name stays in the box after the list
 * closes; focusing the box empties it to search again. */
function TestCasePickerTypeahead({ filter, onChange }: Props) {
  const [focused, setFocused] = useState(false)
  // Whether focus is in the box, read in the same event.
  const focusedRef = useRef(false)
  const [q, setQ] = useState('')
  // Debounce the regex query so a fast typist doesn't fan out N
  // Mongo regex queries per word — and so out-of-order responses
  // can't race the user's final keystroke. 250ms is the typical
  // typeahead debounce window.
  const [debouncedQ, setDebouncedQ] = useState(q)
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q), 250)
    return () => clearTimeout(t)
  }, [q])
  const optionsQuery = useQuery({
    queryKey: ['admin-bi-pickers', 'test-cases', filter.variantId, debouncedQ],
    queryFn: () => adminBiPickersAPI.listTestCases(filter.variantId!, debouncedQ),
    enabled: !!filter.variantId && focused,
  })
  // Resolve the chosen id to its display name. Passes `pinnedId` so
  // the server pins the chosen case to the response even when it
  // sorts past the 50-row alphabetical window. Previously a case sorting past index 50
  // would render as an 8-char id prefix.
  const chosenQuery = useQuery({
    queryKey: ['admin-bi-pickers', 'test-case-resolve', filter.testCaseId, filter.variantId],
    queryFn: () => adminBiPickersAPI.listTestCases(filter.variantId!, '', filter.testCaseId),
    enabled: !!filter.testCaseId && !!filter.variantId,
  })
  const chosenName = filter.testCaseId
    ? chosenQuery.data?.find(c => c.id === filter.testCaseId)?.name
        ?? filter.testCaseId.slice(0, 8)
    : ''

  const cases = optionsQuery.data ?? []
  const options = [
    { value: ALL_TEST_CASES, label: 'All test cases', content: <span className="font-sans italic text-muted-foreground">All test cases</span> },
    ...cases.map(c => ({ value: c.id, label: c.name, content: <span className="font-sans">{c.name}</span> })),
  ]

  return (
    <div className="flex flex-col gap-1">
      <Combobox
        label="Test case"
        labelClassName="block mb-1 text-xs font-normal leading-normal text-muted-foreground"
        value={focused ? q : chosenName}
        onChange={setQ}
        options={options}
        // Tab moves on without choosing.
        pickOnTab={false}
        // The server already narrowed the list to what's typed, to at most
        // 50 cases; show them all, with "All test cases" on top.
        filter={false}
        maxOptions={options.length}
        loading={focused && optionsQuery.isFetching && cases.length === 0}
        onPick={(id) => {
          onChange({ ...filter, testCaseId: id === ALL_TEST_CASES ? undefined : id })
          // Focus stays in the box, which now shows the picked name.
          setQ(id === ALL_TEST_CASES ? '' : cases.find(c => c.id === id)?.name ?? '')
        }}
        onFocus={() => {
          // Empty the box to search only when focus arrives from outside:
          // React Aria hands focus back to the box when its list closes
          // after a pick, which would empty the picked name.
          if (!focusedRef.current) setQ('')
          focusedRef.current = true
          setFocused(true)
        }}
        onBlur={() => {
          focusedRef.current = false
          setFocused(false)
        }}
        placeholder={filter.testCaseId ? '' : 'All test cases'}
        inputClassName="text-xs h-8"
        className="w-56"
        listClassName="w-72"
      />
      {focused && optionsQuery.isSuccess && cases.length === 0 && (
        <p className="text-[11px] text-muted-foreground italic">No matches</p>
      )}
    </div>
  )
}

/** The "All test cases" choice in the test case picker; not an id. */
const ALL_TEST_CASES = '__all-test-cases__'

/** Run picker. A searchable dropdown of recent runs scoped to
 * the active filter — replaces the old "paste a runId" field so an
 * operator selects instead of hunting for and pasting a UUID. Picking a
 * run (or pressing Enter on a pasted id) opens the per-run drill-down in
 * a right Drawer over the dashboard — the filters stay put.
 * Options are labeled by run type + pass/fail + relative time + short
 * id; the BI store has no run name (surfacing one would need a BI→OLTP
 * join, deferred).
 *
 * Paste fallback is preserved: type/paste a full id and press Enter to
 * open it directly, even if it isn't in the recent list (deep-link). */
function RunPicker({ filter, onOpenRun }: { filter: BiFilter; onOpenRun?: (runId: string) => void }) {
  const tz = useUserTimezone()
  const [q, setQ] = useState('')
  const [focused, setFocused] = useState(false)
  // Set when a list pick handles Enter, so the paste fallback below
  // doesn't also open what is typed.
  const pickedRef = useRef(false)

  const runsQuery = useQuery({
    queryKey: [
      'admin-bi-pickers', 'runs',
      filter.orgId, filter.workspaceId, filter.applicationId, filter.variantId,
      // Both the preset (sinceDays) and the custom range (from/to) key
      // the query so the recent list re-fetches and re-scopes when the
      // operator changes the date window — matching the charts.
      filter.from, filter.to, filter.sinceDays,
    ],
    queryFn: () => adminBiPickersAPI.listRuns({
      orgId: filter.orgId,
      workspaceId: filter.workspaceId,
      applicationId: filter.applicationId,
      variantId: filter.variantId,
      from: filter.from,
      to: filter.to,
      sinceDays: filter.sinceDays,
    }),
    enabled: focused,
  })

  // The BI store has no run name to match on, so typing filters the
  // recent list by run-id substring. (A full pasted id that isn't in
  // the list still navigates via the Enter handler below.)
  const all = runsQuery.data ?? []
  const needle = q.trim().toLowerCase()
  const visible = needle ? all.filter(r => r.runId.toLowerCase().includes(needle)) : all

  function go(runId: string) {
    // Open the drill-down Drawer over the current (filtered) dashboard
    // via the host's `?run=<id>` handler — no navigation, so the
    // operator's filters survive.
    onOpenRun?.(runId)
    setQ('')
  }

  const options = visible.map(r => {
    const total = r.testsPassed + r.testsFailed + r.testsSkipped
    const ok = r.testsFailed === 0
    const kind = r.runType ? runTypeDisplayLabel(r.runType) : 'Run'
    const when = formatRelativeTime(new Date(r.completedAt), tz)
    return {
      value: r.runId,
      // What a screen reader hears, and what typing matches.
      label: `${kind}, ${r.testsPassed} of ${total} passed, ${when}, ${r.runId.slice(0, 8)}`,
      content: (
        <span className="flex items-center gap-2 font-sans">
          <span className="font-medium">{kind}</span>
          <span className={ok ? 'text-success' : 'text-destructive'}>
            {ok ? '✓' : '✕'} {r.testsPassed}/{total}
          </span>
          <span className="text-muted-foreground">{when}</span>
          <span className="ml-auto font-mono text-muted-foreground">{r.runId.slice(0, 8)}</span>
        </span>
      ),
    }
  })

  return (
    <div className="flex flex-col gap-1">
      <Combobox
        label="Run"
        labelClassName="block mb-1 text-xs font-normal leading-normal text-muted-foreground"
        value={q}
        onChange={setQ}
        options={options}
        // Tab moves on without choosing.
        pickOnTab={false}
        // Narrowed above, by run id, from the server's bounded list.
        filter={false}
        maxOptions={options.length}
        loading={focused && runsQuery.isLoading}
        onPick={(runId) => {
          pickedRef.current = true
          go(runId)
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={e => {
          if (e.key !== 'Enter') return
          // Paste fallback: a full id typed or pasted opens directly, when
          // Enter didn't pick from the list. Reject obvious garbage
          // (whitespace, > 64 chars) so a stray paste doesn't break the
          // destination route match.
          const trimmed = q.trim()
          pickedRef.current = false
          setTimeout(() => {
            if (pickedRef.current) return
            if (!trimmed || trimmed.length > 64 || /\s/.test(trimmed)) return
            go(trimmed)
          }, 0)
        }}
        placeholder="Search recent runs…"
        inputClassName="text-xs h-8 font-mono"
        className="w-56"
        listClassName="w-80"
      />
      {focused && !runsQuery.isLoading && visible.length === 0 && (
        <p className="text-[11px] text-muted-foreground italic">
          {needle ? 'No matching recent run — press Enter to open this id' : 'No recent runs'}
        </p>
      )}
    </div>
  )
}
