import { useEffect, useMemo, useState } from 'react'
import { Terminal, Loader2, ChevronsUpDown, ChevronsDownUp } from 'lucide-react'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  CardContent,
  CardTitle,
  Chip,
  SearchField,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  ToggleButton,
  ToggleButtonGroup,
  Disclosure,
  DisclosureTrigger,
  DisclosurePanel,
} from '@/components/ui'
import type { RunLogTestRef, RunLogWords } from '@ottotester/shared-types'
import { useWorkspacePath } from '@/hooks/useWorkspacePath'
import { testsPageHref } from '@/pages/Tests/useTestsSelection'
import { RESULT_BADGE, RUN_LOG_FILTERS, testsNotCreated, type RunLogFilterId } from './runLogFilters'
import { testRunsAPI } from '@/lib/api'
import type { TestRunPhase } from '@/lib/api'
import { formatTime } from '@/lib/utils'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import type { TestLog, LogAgent } from '@/types'

interface ActivityLogProps {
  /** If provided, render these logs directly (live-run path populated via WebSocket). */
  logs?: TestLog[]
  /**
   * The run's ID. When `logs` is absent, its logs are fetched via API
   * (past-run path). Either way, a new run starts again from its latest lines.
   */
  runId?: string
  /** Drives the "Processing..." spinner at the bottom while a run is in flight. */
  isRunning?: boolean
  /**
   * The run's current phase. Drives the live "Now doing" banner — the
   * banner names the agent that owns this phase. Absent for historical
   * runs and any caller without a live phase; the banner is then hidden.
   */
  phase?: TestRunPhase
  /** Start collapsed/expanded. Defaults to expanded. */
  defaultExpanded?: boolean
  /** The run's app and variant, so a line's link opens its test in them. */
  appId?: string
  variantId?: string
}

/**
 * Display-facing agent identity. Distinct from the persisted/runtime
 * `LogAgent` because the hint-extraction agent is emitted by the
 * runtime as `extractor` but MUST display as "Analyzer" in this UI
 * (the same `extractor → analyzer` mapping the admin appSettings UI
 * applies via `ADMIN_TO_RUNTIME`). The chip must never leak `extractor`.
 * `auditor` and `rag` pass through unchanged — their runtime
 * names already read well as display labels.
 */
type DisplayAgent =
  | 'planner'
  | 'generator'
  | 'executor'
  | 'healer'
  | 'analyzer'
  | 'auditor'
  | 'rag'
  | 'system'

/** Map a persisted/runtime agent tag to its display identity. The
 * `extractor → analyzer` rename is the only cross-name mapping;
 * `auditor` / `rag` pass through unchanged. An absent tag (rows
 * written before agent attribution was added) falls back to
 * `system`. */
function toDisplayAgent(agent: LogAgent | undefined): DisplayAgent {
  if (agent === 'extractor') return 'analyzer'
  if (
    agent === 'planner' ||
    agent === 'generator' ||
    agent === 'executor' ||
    agent === 'healer' ||
    agent === 'auditor' ||
    agent === 'rag'
  ) {
    return agent
  }
  return 'system'
}

/**
 * Per-agent accent palette.
 *
 * `c` / `bg` / `bd` reference the `--agent-*` CSS custom properties
 * defined in `index.css` under `:root` (light) and `.dark` (dark), so
 * each agent's accent flips with the active theme rather than being a
 * hardcoded dark-only hex. The component keeps its inline-`style`
 * structure — only the values became theme-flipping vars.
 */
const AGENT_STYLE: Record<DisplayAgent, { label: string; c: string; bg: string; bd: string }> = {
  planner: { label: 'Planner', c: 'var(--agent-planner)', bg: 'var(--agent-planner-bg)', bd: 'var(--agent-planner-bd)' },
  generator: { label: 'Generator', c: 'var(--agent-generator)', bg: 'var(--agent-generator-bg)', bd: 'var(--agent-generator-bd)' },
  executor: { label: 'Executor', c: 'var(--agent-executor)', bg: 'var(--agent-executor-bg)', bd: 'var(--agent-executor-bd)' },
  healer: { label: 'Healer', c: 'var(--agent-healer)', bg: 'var(--agent-healer-bg)', bd: 'var(--agent-healer-bd)' },
  analyzer: { label: 'Analyzer', c: 'var(--agent-analyzer)', bg: 'var(--agent-analyzer-bg)', bd: 'var(--agent-analyzer-bd)' },
  auditor: { label: 'Auditor', c: 'var(--agent-auditor)', bg: 'var(--agent-auditor-bg)', bd: 'var(--agent-auditor-bd)' },
  // The runtime/persisted tag stays `rag` (Retrieval-Augmented
  // Generation) — what the codebase calls hint retrieval. The chip
  // label here is `Agent Memory` to match the brand vocabulary
  // everywhere users see it (sidebar nav, Analytics tab, Hints page).
  rag: { label: 'Agent Memory', c: 'var(--agent-rag)', bg: 'var(--agent-rag-bg)', bd: 'var(--agent-rag-bd)' },
  system: { label: 'System', c: 'var(--agent-system)', bg: 'var(--agent-system-bg)', bd: 'var(--agent-system-bd)' },
}

/**
 * Fixed pill order — so a pill that appears mid-run lands in a stable
 * slot. Ordered by invocation sequence through the run: the planner
 * runs first; `rag` (hint retrieval) feeds the generator's prompt, so
 * it precedes it; the generator runs; the `auditor` grades the
 * generator's output, so it follows it; then executor → healer;
 * `analyzer` (hint extraction) closes the run. `system` comes last:
 * its lines are the run's own, not one agent's. It has a pill like the
 * rest, so its lines can be kept while other agents are filtered; with no
 * pill, pressing any agent hid every System line with no way back.
 */
const PILL_AGENT_ORDER: DisplayAgent[] = [
  'planner',
  'rag',
  'generator',
  'auditor',
  'executor',
  'healer',
  'analyzer',
  'system',
]

/**
 * Map a run phase to its display agent — drives the "Now doing"
 * banner. Mirrors the server's `phaseToAgent` (`verifying` folds into
 * the healer; `processing` is the analyzer). `preparing` / `healed` /
 * an absent phase have no specific agent → the banner stays hidden.
 */
function phaseToDisplayAgent(phase: TestRunPhase | undefined): DisplayAgent | null {
  switch (phase) {
    case 'planning':
      return 'planner'
    case 'generating':
      return 'generator'
    case 'executing':
      return 'executor'
    case 'healing':
    case 'verifying':
      return 'healer'
    case 'processing':
      return 'analyzer'
    default:
      return null
  }
}

/**
 * One-liner shown in the "Now doing" banner per active agent. Keyed by
 * every `DisplayAgent` so the record stays total. `auditor` and `rag`
 * never actually surface in the banner — they aren't phases, so
 * `phaseToDisplayAgent` never returns them — but their entries keep
 * the `Record<DisplayAgent, string>` type total.
 */
const NOW_DOING: Record<DisplayAgent, string> = {
  planner: 'exploring the application and planning test cases…',
  generator: 'writing Playwright test specs…',
  executor: 'running the generated tests…',
  healer: 'diagnosing failures and re-running to verify fixes…',
  analyzer: 'extracting hints from the run…',
  auditor: 'grading the quality of the agents’ output…',
  rag: 'retrieving relevant hints from memory…',
  system: 'working…',
}

/** Parsed shape of a `TestLog.details` thinking payload. */
interface Thinking {
  reasoning: string | null
  actions: string[]
}

/**
 * Parse the AgentRunner's `details` payload into Reasoning + Actions.
 * The runner emits a plain text block:
 *
 *   Reasoning:
 *   <narration>
 *
 *   Actions:
 *   → tool_a(...)
 *   → tool_b(...)
 *
 * Either section may be absent. Anything that doesn't match the
 * headers is treated as raw reasoning so no thinking payload is lost.
 */
function parseThinking(details: string): Thinking {
  const reasonMatch = details.match(/Reasoning:\n([\s\S]*?)(?:\n\nActions:\n|$)/)
  const actionsMatch = details.match(/Actions:\n([\s\S]*)$/)
  const actions = actionsMatch
    ? actionsMatch[1]
        .split('\n')
        .map((l) => l.replace(/^→\s*/, '').trim())
        .filter(Boolean)
    : []
  let reasoning = reasonMatch ? reasonMatch[1].trim() : null
  if (!reasoning && actions.length === 0) {
    // No recognized headers — surface the whole payload as reasoning.
    reasoning = details.trim() || null
  }
  return { reasoning, actions }
}

/** A single log row + its expand-on-demand thinking panel. The parent
 * fully owns `expanded` so it can:
 *   - default new rows to expanded while the run is in progress
 *   - persist explicit operator collapses across live updates
 *   - apply bulk expand-all / collapse-all without an indirection signal
 */
/**
 * What a line says after the words its text starts with: the stage and
 * result, the test and the step are shown on their own, so they aren't
 * repeated. Built from the line's saved words; a text that doesn't start
 * with them is shown whole.
 */
function saidAfterWords(message: string, words: RunLogWords): string {
  // As the server writes a step: by its number and words, by its number
  // alone, or by its words alone for a step the plan gave no number.
  const step = words.stepNumber !== undefined
    ? [words.stepWords ? `step ${words.stepNumber}: ${words.stepWords}` : `step ${words.stepNumber}`]
    : words.stepWords ? [`the step "${words.stepWords}"`] : []
  const prefix = [words.stage, words.result, ...(words.test ? [`test: ${words.test}`] : []), ...step].join(' · ')
  if (message === prefix) return ''
  return message.startsWith(`${prefix} · `) ? message.slice(prefix.length + 3) : message
}

function LogRow({
  log,
  expanded,
  onToggle,
  hrefOf,
}: {
  log: TestLog
  expanded: boolean
  onToggle: () => void
  /** The address that opens a line's test, at a step when given. */
  hrefOf: (ref: RunLogTestRef, step?: number) => string
}) {
  const tz = useUserTimezone()
  const agent = toDisplayAgent(log.agent)
  const style = AGENT_STYLE[agent]
  const hasThinking = Boolean(log.details && log.details.trim())
  const thinking = hasThinking ? parseThinking(log.details as string) : null
  const words = log.words
  const badge = words ? RESULT_BADGE[words.result] : undefined
  const said = words ? saidAfterWords(log.message, words) : log.message

  const levelClass =
    log.level === 'error'
      ? 'text-destructive'
      : log.level === 'warn'
        ? 'text-amber-600 dark:text-amber-400'
        : 'text-foreground'

  return (
    <TableRow>
      <TableCell className="whitespace-nowrap align-top font-mono text-[11px] text-muted-foreground tabular-nums">
        {formatTime(log.timestamp, tz)}
      </TableCell>
      <TableCell className="whitespace-nowrap align-top">
        {words && badge ? (
          <>
            <Badge variant={badge.tone}>{badge.label}</Badge>
            <span className="mt-0.5 block font-mono text-[11px] text-muted-foreground">
              {words.stage} · {words.result}
            </span>
          </>
        ) : (
          <span
            className="rounded px-1.5 font-mono text-[10px] font-bold uppercase tracking-wide"
            style={{ color: style.c, backgroundColor: style.bg, border: `1px solid ${style.bd}` }}
          >
            {style.label}
          </span>
        )}
      </TableCell>
      <TableCell className="align-top">
        <Disclosure expanded={expanded} onExpandedChange={onToggle}>
          {words?.test && (
            <span className="block text-xs font-medium text-foreground">
              {/* A test the line links to opens it; its numbered step opens
                  it at that step. A line with no link names them only. */}
              {words.testRef ? (
                <Button variant="link" className="h-auto p-0 text-xs font-medium" href={hrefOf(words.testRef)}>
                  {words.test}
                </Button>
              ) : words.test}
              {(words.stepNumber !== undefined || words.stepWords) && (
                <span className="ml-2.5 font-normal text-muted-foreground">
                  {words.testRef && words.stepNumber !== undefined ? (
                    <Button variant="link" className="h-auto p-0 text-xs font-normal" href={hrefOf(words.testRef, words.stepNumber)}>
                      {`Step ${words.stepNumber}${words.stepWords ? `: ${words.stepWords}` : ''}`}
                    </Button>
                  ) : words.stepNumber !== undefined
                    ? `Step ${words.stepNumber}${words.stepWords ? `: ${words.stepWords}` : ''}`
                    : `Step: ${words.stepWords}`}
                </span>
              )}
            </span>
          )}
          <span className="flex items-baseline gap-2">
            {said && <span className={`flex-1 break-words ${levelClass}`}>{said}</span>}
            {hasThinking && (
              <DisclosureTrigger
                className="shrink-0 rounded px-1.5 py-px text-[10px] font-medium"
                style={{ color: style.c, backgroundColor: style.bg, border: `1px solid ${style.bd}` }}
              >
                {expanded ? '▾ thinking' : '▸ thinking'}
              </DisclosureTrigger>
            )}
          </span>
      {thinking && (
        <DisclosurePanel>
        {/* Thinking panel — structural colors are theme tokens
        // so the Reasoning prose + Actions list read in both themes.
        // The per-agent accent (`style.c`) is kept for the agent-
        // colored border + section headers + arrows — that flips via
            the `--agent-*` CSS vars. */}
        <div
          className="mb-1 mt-1 overflow-hidden rounded-md bg-muted"
          style={{ border: `1px solid ${style.bd}` }}
        >
          {thinking.reasoning && (
            <div className="border-b border-border px-3 py-2">
              <div
                className="mb-1 text-[10px] font-bold uppercase tracking-wide"
                style={{ color: style.c }}
              >
                Reasoning
              </div>
              <div className="whitespace-pre-wrap text-[12px] italic text-foreground">
                {thinking.reasoning}
              </div>
            </div>
          )}
          {thinking.actions.length > 0 && (
            <div className="px-3 py-2">
              <div
                className="mb-1 text-[10px] font-bold uppercase tracking-wide"
                style={{ color: style.c }}
              >
                Actions · {thinking.actions.length} tool {thinking.actions.length === 1 ? 'call' : 'calls'}
              </div>
              <div className="flex flex-col gap-1">
                {thinking.actions.map((act, i) => (
                  <div key={i} className="flex gap-2 font-mono text-[11px] text-muted-foreground">
                    <span style={{ color: style.c }}>→</span>
                    <span className="text-foreground">{act}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
        </DisclosurePanel>
      )}
        </Disclosure>
      </TableCell>
    </TableRow>
  )
}

/** Most lines one request reads; the server's own most. */
const LOG_PAGE = 5000

/**
 * Most lines drawn at first, and how many more "Show earlier lines" adds.
 * Drawing thousands of rows at once froze the page for seconds; the
 * latest lines are the ones a person reads first.
 */
export const RUN_LOG_ROWS = 300

/**
 * Every line of a saved run, read a page at a time, so a line past the
 * first page is counted and shown too. Stops at the total the server
 * gives, or at a page that comes back empty.
 */
async function allLogsOf(runId: string) {
  const rows: Awaited<ReturnType<typeof testRunsAPI.getLogs>>['logs'] = []
  for (;;) {
    const page = await testRunsAPI.getLogs(runId, { offset: rows.length, limit: LOG_PAGE })
    rows.push(...page.logs)
    if (page.logs.length === 0 || rows.length >= page.total) return rows
  }
}

export function ActivityLog({ logs, runId, isRunning, phase, defaultExpanded = true, appId, variantId }: ActivityLogProps) {
  const wp = useWorkspacePath()
  const hrefOf = (ref: RunLogTestRef, step?: number) =>
    wp(testsPageHref({ kind: ref.kind, id: ref.id, ...(step !== undefined ? { step } : {}), ...(appId ? { appId } : {}), ...(variantId ? { variantId } : {}) }))
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [filter, setFilter] = useState('')
  /** Agents currently selected in the pill filter. Empty set = no
   * agent filter (show all) — the natural "nothing toggled" state. */
  const [agentFilter, setAgentFilter] = useState<Set<DisplayAgent>>(new Set())
  const [shown, setShown] = useState<RunLogFilterId>('all')
  /** A saved run's lines, with the run they belong to. */
  const [fetched, setFetched] = useState<{ runId: string; rows: TestLog[] } | null>(null)
  const [fetchError, setFetchError] = useState<string | null>(null)
  /**
   * Per-row thinking-panel expansion, keyed by the row's sourceIndex
   * (the row's index in the unfiltered log stream — stable across text
   * + agent filter changes and across appends, since the log stream is
   * append-only). The Map is the source of truth for every visible
   * row; the parent owns it so that:
   *
   *   - on mount + on each new row that streams in, the default is
   *     `isRunning` — so an operator opening a live run sees every
   *     section expanded by default, including sections that appear
   *     after mount;
   *   - explicit per-row toggles and bulk expand-all / collapse-all
   *     commands both write directly here, so operator intent persists
   *     across subsequent live updates — a row the operator collapsed
   *     does NOT re-expand when fresh logs arrive;
   *   - flipping `isRunning` mid-view (the run completes while the
   *     operator is watching) does NOT mutate already-seeded entries,
   *     so existing expanded sections stay expanded.
   */
  const [expandedRows, setExpandedRows] = useState<Map<number, boolean>>(new Map())

  // Fetch only when caller doesn't have the logs in hand. Live-run callers
  // always pass `logs`; past-run callers pass only `runId`.
  useEffect(() => {
    // Clear any stale error up front — covers switching to the `logs`
    // prop, a `runId` change, and the start of a fresh fetch. A
    // successful fetch then simply leaves it cleared.
    setFetchError(null)
    if (logs || !runId) {
      setFetched(null)
      return
    }
    let cancelled = false
    allLogsOf(runId)
      .then((rows) => {
        if (cancelled) return
        setFetched({ runId, rows: rows.map((l) => ({
          timestamp: new Date(l.timestamp),
          level: l.level,
          message: l.message,
          details: l.details,
          agent: l.agent,
          ...(l.words ? { words: l.words } : {}),
        })) })
      })
      .catch((err) => {
        if (!cancelled) setFetchError(err instanceof Error ? err.message : String(err))
      })
    return () => { cancelled = true }
  }, [logs, runId])

  // Debug lines never show, for a live run or a saved one: they're for
  // whoever runs the server, and the filters count only what's shown.
  // A saved run's lines show only once they're its own: while another
  // run's lines are still held, nothing is drawn, so "Show earlier
  // lines" can't be pressed for the wrong run.
  const displayLogs: TestLog[] = useMemo(
    () => (logs ?? (fetched && fetched.runId === runId ? fetched.rows : [])).filter((l) => l.level !== 'debug'),
    [logs, fetched, runId],
  )

  // Distinct agents that have acted, in fixed order — drives the pill
  // row, so a pill "appears" the first time its agent emits a line.
  const presentAgents = useMemo(() => {
    const seen = new Set<DisplayAgent>()
    for (const log of displayLogs) seen.add(toDisplayAgent(log.agent))
    return PILL_AGENT_ORDER.filter((a) => seen.has(a))
  }, [displayLogs])

  // "Now doing" — the agent owning the live phase. Hidden once the run
  // is no longer running, or when the phase has no specific agent.
  const nowAgent = isRunning ? phaseToDisplayAgent(phase) : null

  // Carry each row's index in the *unfiltered* source so `LogEntry`
  // keys stay stable when the text/agent filters change. Keying by the
  // filtered index would reindex on every filter change and a row's
  // expanded "thinking" state would jump to a different entry.
  // The text search and the agent pills, which every plain filter's count
  // and lines are taken from.
  const searchedLogs = displayLogs
    .map((log, sourceIndex) => ({ log, sourceIndex }))
    .filter(({ log }) => {
      if (filter && !log.message.toLowerCase().includes(filter.toLowerCase())) return false
      if (agentFilter.size > 0 && !agentFilter.has(toDisplayAgent(log.agent))) return false
      return true
    })
  const notCreated = useMemo(() => testsNotCreated(displayLogs), [displayLogs])
  const shownFilter = RUN_LOG_FILTERS.find((f) => f.id === shown) ?? RUN_LOG_FILTERS[0]
  const filteredLogs = searchedLogs.filter(({ log }) => shownFilter.keeps(log, notCreated))

  // Only the latest lines the filters keep are drawn; "Show earlier lines"
  // adds more. Picking another filter, search or run starts again from the
  // latest. The counts above still cover every line.
  const drawKey = `${runId ?? ''}|${shown}|${filter}|${[...agentFilter].sort().join(',')}`
  const [drawn, setDrawn] = useState({ key: drawKey, rows: RUN_LOG_ROWS })
  // React's way to reset state when what it depends on changes: set it
  // during render, so the stale row count is never drawn.
  if (drawn.key !== drawKey) setDrawn({ key: drawKey, rows: RUN_LOG_ROWS })
  const drawnRows = drawn.key === drawKey ? drawn.rows : RUN_LOG_ROWS
  const earlierCount = Math.max(0, filteredLogs.length - drawnRows)
  const drawnLogs = earlierCount > 0 ? filteredLogs.slice(earlierCount) : filteredLogs

  // Whether any *currently visible* entry carries a thinking payload —
  // gates the header's expand-all control. Derived from the drawn rows
  // so the control disappears when filters leave nothing to expand.
  const hasAnyThinking = drawnLogs.some(
    ({ log }) => Boolean(log.details && log.details.trim()),
  )

  /**
   * Seed `expandedRows` for any thinking-bearing row not yet seen.
   * Default = `isRunning` at the moment the row appears, so:
   *   - mounting against a live run seeds every row to `true` → expanded
   *   - new rows arriving mid-run while still running also seed to `true`
   *   - mounting against a completed run seeds every row to `false`
   * Existing entries are NEVER overwritten — operator collapses persist
   * across live updates, and a mid-view run completion doesn't force
   * already-expanded rows back to collapsed.
   *
   * A single functional `setExpandedRows` call handles all new rows in
   * one pass; the early return when nothing new appeared avoids a
   * pointless re-render on every websocket tick that didn't add a
   * thinking-bearing entry.
   */
  useEffect(() => {
    setExpandedRows((prev) => {
      let next: Map<number, boolean> | null = null
      const defaultExpansion = Boolean(isRunning)
      displayLogs.forEach((log, sourceIndex) => {
        if (!log.details || !log.details.trim()) return
        if (prev.has(sourceIndex)) return
        if (next === null) next = new Map(prev)
        next.set(sourceIndex, defaultExpansion)
      })
      return next ?? prev
    })
    // `expandedRows` is intentionally NOT in the dep array: the effect's
    // job is to react to changes in the log stream, not to its own
    // writes. Including it would cause a render-update loop on every
    // seed. The `prev.has(...)` guard inside the updater defends against
    // double-seeding the same row.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [displayLogs, isRunning])

  /**
   * Toggle a single row's expanded state — operator's explicit click.
   * Persists across subsequent live updates because the seeding effect
   * never overwrites an existing entry.
   */
  function toggleRow(sourceIndex: number) {
    setExpandedRows((prev) => {
      const next = new Map(prev)
      next.set(sourceIndex, !next.get(sourceIndex))
      return next
    })
  }

  /**
   * Bulk expand-all / collapse-all — write the same value into every
   * currently-visible thinking-bearing row. Hidden rows (filtered out)
   * keep their current state so toggling filters back doesn't surface
   * an unexpected mass change the operator never asked for.
   */
  const isAllExpanded = drawnLogs
    .filter(({ log }) => Boolean(log.details && log.details.trim()))
    .every(({ sourceIndex }) => expandedRows.get(sourceIndex) === true)
  function setAllVisible(expandedValue: boolean) {
    setExpandedRows((prev) => {
      const next = new Map(prev)
      for (const { log, sourceIndex } of drawnLogs) {
        if (!log.details || !log.details.trim()) continue
        next.set(sourceIndex, expandedValue)
      }
      return next
    })
  }

  function toggleAgent(agent: DisplayAgent) {
    setAgentFilter((prev) => {
      const next = new Set(prev)
      if (next.has(agent)) next.delete(agent)
      else next.add(agent)
      return next
    })
  }

  return (
    <Disclosure expanded={expanded} onExpandedChange={setExpanded} className="contents">
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
        {/* The title is the button that opens and closes the Run Log, so
            the keyboard reaches it and a screen reader hears whether the
            log is open. It fills the header beside "Expand all". */}
        <CardTitle className="flex-1">
          <DisclosureTrigger className="flex w-full items-center gap-2 text-left cursor-pointer rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <Terminal className="h-4 w-4" />
            Run Log
            <Chip className="ml-1 px-1.5 py-0 hover:bg-transparent">{searchedLogs.length}</Chip>
          </DisclosureTrigger>
        </CardTitle>
        {/* Expand/collapse every thinking panel at once. Shown only
            when the panel is open and at least one entry has thinking.
            It sits beside the Run Log's own button, not inside it. */}
        {expanded && hasAnyThinking && (
          <Button
            variant="bare"
            type="button"
            onPress={() => setAllVisible(!isAllExpanded)}
            className="flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            {isAllExpanded ? (
              <><ChevronsDownUp className="h-3 w-3" />Collapse all</>
            ) : (
              <><ChevronsUpDown className="h-3 w-3" />Expand all</>
            )}
          </Button>
        )}
      </CardHeader>
      <DisclosurePanel>
        <CardContent>
          {/* Agent pills — appear as each one first acts; click to filter.
              The label reads "Agents" for the regular user: the chip
              taxonomy (planner / generator / executor / healer / analyzer
              / auditor / memory) names what the system is doing without
              leaking internal terms like "component" or "RAG". */}
          {presentAgents.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                Agents
              </span>
              {presentAgents.map((agent) => {
                const style = AGENT_STYLE[agent]
                const selected = agentFilter.size === 0 || agentFilter.has(agent)
                const isActive = nowAgent === agent
                return (
                  <ToggleButton
                    key={agent}
                    // A press doesn't reach the row behind it: React Aria stops it.
                    pressed={agentFilter.has(agent)}
                    onPressedChange={() => toggleAgent(agent)}
                    className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-[filter] hover:brightness-125"
                    style={{
                      color: style.c,
                      backgroundColor: style.bg,
                      border: `1px solid ${style.bd}`,
                      opacity: selected ? 1 : 0.4,
                    }}
                  >
                    <span
                      className="h-[7px] w-[7px] rounded-full"
                      style={{ backgroundColor: style.c }}
                    />
                    {style.label}
                    <span className={isActive ? 'inline-block animate-spin' : ''}>
                      {isActive ? '⟳' : '✓'}
                    </span>
                  </ToggleButton>
                )
              })}
            </div>
          )}

          {/* "Now doing" banner — the currently-active agent. */}
          {nowAgent && (
            <div
              className="mb-2 flex items-center gap-2.5 rounded-md px-3 py-2"
              style={{
                backgroundColor: AGENT_STYLE[nowAgent].bg,
                border: `1px solid ${AGENT_STYLE[nowAgent].bd}`,
              }}
            >
              <span
                className="inline-block animate-spin text-sm"
                style={{ color: AGENT_STYLE[nowAgent].c }}
              >
                ⟳
              </span>
              <span className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground">
                Now
              </span>
              <span
                className="text-xs font-bold"
                style={{ color: AGENT_STYLE[nowAgent].c }}
              >
                {AGENT_STYLE[nowAgent].label}
              </span>
              <span className="text-xs text-foreground">
                {NOW_DOING[nowAgent]}
              </span>
            </div>
          )}

          {/* Plain filters, one at a time, each with how many lines it
              keeps. They read the words the server saved with each line,
              and combine with the agent pills and the text search. */}
          {displayLogs.length > 0 && (
            <ToggleButtonGroup
              selectionMode="single"
              aria-label="Show"
              value={shown}
              onChange={(v) => setShown(v as RunLogFilterId)}
              className="mb-2 flex flex-wrap items-center gap-1"
            >
              {RUN_LOG_FILTERS.map((f) => (
                <ToggleButton
                  key={f.id}
                  value={f.id}
                  className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted data-[selected]:bg-primary data-[selected]:text-primary-foreground"
                >
                  {f.label}
                  <span className="rounded-full bg-muted px-1.5 text-[11px] tabular-nums text-muted-foreground">
                    {searchedLogs.filter(({ log }) => f.keeps(log, notCreated)).length}
                  </span>
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
          )}

          {/* Text filter (kept) — combines with the agent pill filter. */}
          <div className="mb-2">
            <SearchField
              aria-label="Filter logs"
              placeholder="Filter logs..."
              value={filter}
              onChange={setFilter}
              inputClassName="h-7"
            />
          </div>

          <div className="text-xs">
            {fetchError && (
              <div className="text-destructive">Failed to load logs: {fetchError}</div>
            )}
            {earlierCount > 0 && (
              <div className="mb-2 flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onPress={() => setDrawn({ key: drawKey, rows: drawnRows + RUN_LOG_ROWS })}
                >
                  Show earlier lines
                </Button>
                <span className="text-muted-foreground">
                  {earlierCount} earlier {earlierCount === 1 ? 'line' : 'lines'} not shown
                </span>
              </div>
            )}
            {filteredLogs.length > 0 && (
              <Table aria-label="Run log" containerClassName="max-h-80 rounded border" className="text-xs">
                <TableHeader className="sticky top-0 bg-background">
                  <TableRow>
                    <TableHead isRowHeader className="h-8 px-2">Time</TableHead>
                    <TableHead className="h-8 px-2">Result</TableHead>
                    <TableHead className="h-8 px-2">What happened</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {drawnLogs.map(({ log, sourceIndex }) => (
                    <LogRow
                      key={sourceIndex}
                      log={log}
                      expanded={expandedRows.get(sourceIndex) === true}
                      onToggle={() => toggleRow(sourceIndex)}
                      hrefOf={hrefOf}
                    />
                  ))}
                </TableBody>
              </Table>
            )}
            {isRunning && (
              <div className="flex items-center gap-2 text-muted-foreground">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>Processing...</span>
              </div>
            )}
            {!isRunning && displayLogs.length === 0 && !fetchError && (
              <div className="text-muted-foreground">No log entries.</div>
            )}
            {!isRunning && displayLogs.length > 0 && filteredLogs.length === 0 && !fetchError && (
              <div className="py-6 text-center text-muted-foreground">
                {filter || agentFilter.size > 0 ? 'No log entries match the current filter.' : shownFilter.empty}
              </div>
            )}
            {/* Counted, like the header and "All lines", over the lines the
                search and the agent buttons keep. It stays when a filter
                draws none of them, under the message saying why. */}
            {searchedLogs.length > 0 && (
              <p className="mt-2 text-muted-foreground">
                {drawnLogs.length < searchedLogs.length
                  ? `Showing ${drawnLogs.length} of ${searchedLogs.length} ${searchedLogs.length === 1 ? 'line' : 'lines'}.`
                  : `Showing all ${searchedLogs.length} ${searchedLogs.length === 1 ? 'line' : 'lines'}.`}
              </p>
            )}
          </div>
        </CardContent>
      </DisclosurePanel>
    </Card>
    </Disclosure>
  )
}
