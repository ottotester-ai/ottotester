/**
 * IssuesCard — the run-page surface for the console/network problems
 * captured during a run.
 *
 * Slices 1–2 capture console errors + network 4xx/5xx for every test
 * (pass or fail) and store the per-event lists; the run header already
 * shows the aggregate count tile. This card is the drill-down: which
 * tests had problems — including passing ones — and the actual events
 * on one time-ordered list per test (console + network interleaved by
 * when they happened, since both carry a relative-ms timestamp).
 *
 * Inline card in the run-detail stack (chosen over a drawer so issues
 * read as part of the report and print with it). Grouped by test,
 * fail-first (the server already sorts that way); a single header
 * toggle expands/collapses every group like the activity log; copy is
 * available per event, per test, and for all of them via the shared
 * CopyIconButton.
 *
 * Renders nothing when there are no tests with events. The parent fetches
 * issues for every run (the `/issues` endpoint returns only tests that
 * captured something, so a clean run is a cheap empty list) and relies on
 * this null return to keep the no-signal run free of an empty card.
 */
import { useMemo, useState } from 'react'
import {
  CheckCircle2,
  ChevronsDownUp,
  ChevronsUpDown,
  MinusCircle,
  XCircle,
} from 'lucide-react'
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Chip, Disclosure, DisclosurePanel, DisclosureTrigger } from '@/components/ui'
import { CopyIconButton } from '@/components/CopyIconButton'
import { cn } from '@/lib/utils'
import type { ConsoleLogEntry, NetworkLogEntry, RunIssueTest } from '@/lib/api'

/** The card's DOM id — the run-header Issues tile scroll-links here. */
export const ISSUES_CARD_ID = 'run-issues-card'

interface IssuesCardProps {
  tests: readonly RunIssueTest[]
  isLoading?: boolean
}

/** A console or network event flattened onto one timeline, tagged with
 * its kind and carrying the shared `relativeMs` for ordering. */
type TimelineEvent =
  | { kind: 'console'; relativeMs: number; entry: ConsoleLogEntry }
  | { kind: 'network'; relativeMs: number; entry: NetworkLogEntry }

function buildTimeline(test: RunIssueTest): TimelineEvent[] {
  const events: TimelineEvent[] = [
    ...test.console.map((entry) => ({ kind: 'console' as const, relativeMs: entry.relativeMs, entry })),
    ...test.network.map((entry) => ({ kind: 'network' as const, relativeMs: entry.relativeMs, entry })),
  ]
  // Stable chronological order — the whole point of interleaving is to
  // show a 500 next to the console error it triggered.
  events.sort((a, b) => a.relativeMs - b.relativeMs)
  return events
}

/** `1234` → `1.2s`. The timeline x-axis is "seconds since test start." */
function fmtMs(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

/** One plain-text line for an event — the unit every copy level is built
 * from, so the clipboard text reads the same as the screen. */
function eventToText(ev: TimelineEvent): string {
  if (ev.kind === 'console') {
    const name = ev.entry.errorName ? `${ev.entry.errorName}: ` : ''
    // Append the source location (e.g. the failing resource URL for a
    // "Failed to load resource" 404) — Chromium leaves it out of the message
    // text, so without this the copied line doesn't say WHICH resource.
    const src = ev.entry.source ? `  ${ev.entry.source}` : ''
    return `${fmtMs(ev.relativeMs)}  ${ev.entry.kind}  ${name}${ev.entry.message}${src}`
  }
  const status = ev.entry.pending ? 'pending' : (ev.entry.status ?? '')
  const dur = ev.entry.durationMs !== undefined ? ` (${ev.entry.durationMs}ms)` : ''
  return `${fmtMs(ev.relativeMs)}  ${ev.entry.method} ${status}${dur}  ${ev.entry.url}`
}

function testToText(test: RunIssueTest, timeline: TimelineEvent[]): string {
  return [test.testName, ...timeline.map(eventToText)].join('\n')
}

const FAIL_STATUSES = new Set(['failed', 'timedOut', 'interrupted'])

function StatusIcon({ status }: { status: RunIssueTest['status'] }) {
  if (FAIL_STATUSES.has(status)) return <XCircle className="h-4 w-4 text-destructive" />
  if (status === 'skipped') return <MinusCircle className="h-4 w-4 text-muted-foreground" />
  return <CheckCircle2 className="h-4 w-4 text-success" />
}

export function IssuesCard({ tests, isLoading }: IssuesCardProps) {
  // Per-test timelines, memoized so toggling expansion doesn't re-merge.
  const timelines = useMemo(() => {
    const map = new Map<string, TimelineEvent[]>()
    for (const t of tests) map.set(t.testId, buildTimeline(t))
    return map
  }, [tests])

  // Track collapsed ids (default: all expanded). A Set of the *collapsed*
  // ones keeps "expand all" the cheap empty-set state.
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())

  if (isLoading) {
    return (
      <Card id={ISSUES_CARD_ID}>
        <CardHeader>
          <CardTitle>Issues</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">Loading issues…</p>
        </CardContent>
      </Card>
    )
  }
  if (tests.length === 0) return null

  const totalConsole = tests.reduce((n, t) => n + t.console.length, 0)
  const totalNetwork = tests.reduce((n, t) => n + t.network.length, 0)
  const totalEvents = totalConsole + totalNetwork

  const allExpanded = collapsed.size === 0
  function toggleAll() {
    setCollapsed(allExpanded ? new Set(tests.map((t) => t.testId)) : new Set())
  }
  function toggleOne(id: string) {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const allText = [
    `Issues in this run (${totalEvents} events across ${tests.length} tests)`,
    '',
    ...tests.map((t) => testToText(t, timelines.get(t.testId) ?? [])),
  ].join('\n\n')

  const ToggleIcon = allExpanded ? ChevronsDownUp : ChevronsUpDown

  return (
    <Card id={ISSUES_CARD_ID}>
      <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0">
        <div>
          <CardTitle>Issues</CardTitle>
          <p className="mt-1 text-sm text-muted-foreground">
            {totalEvents} {totalEvents === 1 ? 'event' : 'events'} across{' '}
            {tests.length} {tests.length === 1 ? 'test' : 'tests'} · captured
            from the browser during the run
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <CountPill kind="console" count={totalConsole} />
          <CountPill kind="network" count={totalNetwork} />
          <Button variant="bare"
            type="button"
            onPress={toggleAll}
            title={allExpanded ? 'Collapse all' : 'Expand all'}
            aria-label={allExpanded ? 'Collapse all' : 'Expand all'}
            className="inline-flex h-7 w-7 items-center justify-center rounded border text-muted-foreground hover:bg-muted/50 hover:text-foreground"
          >
            <ToggleIcon className="h-3.5 w-3.5" />
          </Button>
          <CopyIconButton
            value={allText}
            title="Copy all issues"
            ariaLabel="Copy all issues in this run"
            className="h-7 w-7 border"
          />
        </div>
      </CardHeader>

      <CardContent className="p-0">
        {tests.map((test) => {
          const timeline = timelines.get(test.testId) ?? []
          const isCollapsed = collapsed.has(test.testId)
          const passedWithIssues = test.status === 'passed'
          return (
            <Disclosure
              key={test.testId}
              expanded={!isCollapsed}
              onExpandedChange={() => toggleOne(test.testId)}
              className="border-t"
            >
              {/* Group header: the trigger toggles; the copy button beside
                  it only copies. */}
              <div className="flex items-center gap-2 pr-4 hover:bg-muted/40">
                <DisclosureTrigger className="flex flex-1 min-w-0 items-center gap-2 text-left cursor-pointer pl-4 py-3 outline-hidden data-[focus-visible]:ring-1 data-[focus-visible]:ring-inset data-[focus-visible]:ring-ring">
                  <span className="text-muted-foreground">
                    {isCollapsed ? '▸' : '▾'}
                  </span>
                  <StatusIcon status={test.status} />
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold">
                    {test.testName}
                    {test.testFile && (
                      <span className="ml-2 font-mono text-xs font-normal text-muted-foreground">
                        {test.testFile}
                      </span>
                    )}
                  </span>
                  {passedWithIssues && (
                    <Badge variant="statusWarn" className="text-[10px]">
                      passed, but…
                    </Badge>
                  )}
                  <CountPill kind="console" count={test.console.length} />
                  <CountPill kind="network" count={test.network.length} />
                </DisclosureTrigger>
                <CopyIconButton
                  value={testToText(test, timeline)}
                  title="Copy this test's issues"
                  ariaLabel={`Copy issues for ${test.testName}`}
                />
              </div>

              <DisclosurePanel className="space-y-1 px-4 pb-3 pl-10">
                {timeline.map((ev, i) => (
                  <EventRow key={i} ev={ev} />
                ))}
              </DisclosurePanel>
            </Disclosure>
          )
        })}
      </CardContent>

      <div className="border-t bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
        Tests that captured nothing aren't listed. Capture is set per
        template (Report console errors / Report network errors); a test
        with both turned off won't appear here.
      </div>
    </Card>
  )
}

/** A count of what a run captured, as a passive chip: "3 console" or
 * "2 network". A count is not a status, so it carries no status color;
 * the word says which kind it is. Renders nothing at zero. */
function CountPill({ kind, count }: { kind: 'console' | 'network'; count: number }) {
  if (count <= 0) return null
  return (
    <Chip className="text-[10px] px-2 py-0.5 hover:bg-transparent">{`${count} ${kind}`}</Chip>
  )
}

function EventRow({ ev }: { ev: TimelineEvent }) {
  return (
    <div className="grid grid-cols-[44px_16px_1fr_auto] items-start gap-2 border-t border-dashed border-border/60 pt-1.5 first:border-t-0">
      <span className="pt-0.5 text-right font-mono text-[10.5px] text-muted-foreground">
        {fmtMs(ev.relativeMs)}
      </span>
      <span
        className={cn(
          'mt-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-[3px] text-[9px] font-bold text-white',
          ev.kind === 'console' ? 'bg-amber-500' : 'bg-violet-500',
        )}
        aria-hidden
      >
        {ev.kind === 'console' ? '!' : '↔'}
      </span>
      <div className="min-w-0">
        {ev.kind === 'console' ? (
          <>
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-[10.5px] font-semibold text-muted-foreground">
                {ev.entry.kind}
              </span>
              {ev.entry.errorName && (
                <span className="text-[11px] font-semibold text-destructive">
                  {ev.entry.errorName}
                </span>
              )}
            </div>
            <div className="mt-0.5 break-words font-mono text-[11px]">
              {ev.entry.message}
            </div>
            {ev.entry.source && (
              <div className="mt-0.5 break-all font-mono text-[10.5px] text-muted-foreground">
                {ev.entry.source}
              </div>
            )}
          </>
        ) : (
          <>
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-[10.5px] font-semibold text-muted-foreground">
                {ev.entry.method}
              </span>
              <NetworkStatus entry={ev.entry} />
              {ev.entry.durationMs !== undefined && (
                <span className="font-mono text-[10.5px] text-muted-foreground">
                  · {ev.entry.durationMs}ms
                </span>
              )}
            </div>
            <div className="mt-0.5 break-all font-mono text-[11px] text-muted-foreground">
              {ev.entry.url}
            </div>
          </>
        )}
      </div>
      <span className="justify-self-end">
        <CopyIconButton value={eventToText(ev)} title="Copy event" />
      </span>
    </div>
  )
}

/** HTTP status chip. The network timeline mixes the actual error(s) with the
 * surrounding successful requests captured for context, so the chip has to
 * make the error stand out: 5xx red, 4xx amber, everything else (2xx/3xx
 * context) muted. Pending requests read neutral. */
function NetworkStatus({ entry }: { entry: NetworkLogEntry }) {
  if (entry.pending) {
    return (
      <span className="rounded bg-muted px-1 font-mono text-[10.5px] font-bold text-muted-foreground">
        pending
      </span>
    )
  }
  if (entry.status === undefined) return null
  const status = entry.status
  const tone =
    status >= 500
      ? 'bg-destructive/10 text-destructive'
      : status >= 400
        ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/30 dark:text-amber-400'
        : 'bg-muted text-muted-foreground'
  return (
    <span className={cn('rounded px-1 font-mono text-[10.5px] font-bold', tone)}>
      {entry.status}
    </span>
  )
}
