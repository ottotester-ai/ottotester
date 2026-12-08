/**
 * /admin/observability — Global Admin → Observability.
 *
 * Says which tracing tool each agent run's trace goes to, and lists the
 * newest runs, each with a link to its trace in the tool that got it.
 *
 * The page names no tool. Tool labels, the `TRACING_TOOL` setting's name
 * and its values all come from the server, which reads its adapter list,
 * so a new tracing tool needs no change here. Links are built on the
 * server too; the browser never learns a tool's address layout.
 *
 * Install-wide, superadmin-only: `/api/admin/observability` sits behind
 * `requireSuperadmin`. The "Send traces to" choice and each tool's
 * settings card live in `TracingSettings.tsx`.
 *
 * The run list mirrors the Analytics run picker's row (type, tests
 * passed, finished, run id), and its search narrows by run id the same
 * way: the analytics store carries no run name to match on.
 */
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ExternalLink } from 'lucide-react'
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  SearchField,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { cn, formatRelativeTime } from '@/lib/utils'
import {
  adminObservabilityAPI,
  runTypeDisplayLabel,
  type ObservabilityPayload,
  type TracedRunRow,
  type TracingSaveReply,
} from '@/lib/api'
import { SendTracesToCard, ToolSettingsCard } from './TracingSettings'

const OBSERVABILITY_KEY = ['admin', 'observability'] as const

export function ObservabilityPage() {
  const queryClient = useQueryClient()
  const query = useQuery<ObservabilityPayload>({
    queryKey: OBSERVABILITY_KEY,
    queryFn: () => adminObservabilityAPI.get(),
  })

  // A save answers with the new settings: show them at once, then reload
  // the page's data so the runs' links follow a changed link address.
  const onSaved = (reply: TracingSaveReply) => {
    queryClient.setQueryData<ObservabilityPayload>(OBSERVABILITY_KEY, (old) =>
      old ? { ...old, tracing: reply.tracing, settings: reply.settings } : old,
    )
    void queryClient.invalidateQueries({ queryKey: OBSERVABILITY_KEY })
  }

  return (
    <div className="space-y-6 max-w-full">
      <div className="text-xs text-muted-foreground">
        <Link to="/admin" className="hover:text-foreground">
          Global Admin
        </Link>
        {' · '}
        <span>Observability</span>
      </div>

      <div>
        <h1 className="text-2xl font-semibold">Observability</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Where OttoTester sends a trace of each agent run, so you can see what the agents did and how long it took.
        </p>
      </div>

      {query.isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
      {query.isError && (
        <div role="alert" className="rounded border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive">
          {query.error instanceof Error ? query.error.message : 'Could not load the Observability page.'}
        </div>
      )}
      {query.data && (
        <>
          <TracingStatusLine data={query.data} />
          <SendTracesToCard settings={query.data.settings} setting={query.data.setting} onSaved={onSaved} />
          {query.data.settings.tools.map((tool) => (
            <ToolSettingsCard key={tool.id} tool={tool} onSaved={onSaved} />
          ))}
          <RecentRunsCard runs={query.data.runs} />
        </>
      )}
    </div>
  )
}

/** One line: where traces go and what set it, that tracing is off, or
 * what is wrong. */
export function TracingStatusLine({ data }: { data: ObservabilityPayload }) {
  const { tracing, setting } = data
  const choice = data.settings.choice
  const fromFile = `Set by ${setting} in the server's settings file. Choose below to change it.`
  let headline: string
  let detail: string
  let warn = false
  switch (tracing.state) {
    case 'on':
      headline = `Traces go to ${tracing.tool.label}.`
      if (choice.source !== 'saved') detail = fromFile
      else if (!choice.fileValue) detail = 'Chosen on this page.'
      else if (choice.fileValue === tracing.tool.id) detail = "Chosen on this page. The server's settings file says the same."
      else detail = `Chosen on this page. The server's settings file says ${choice.fileValue}, which is not used while a choice is saved here.`
      break
    case 'off':
      if (choice.source === 'unset') {
        headline = 'No tracing tool is set up, so no traces are sent.'
        detail = 'Choose one below, with its settings.'
      } else {
        headline = 'Tracing is off, so no traces are sent.'
        detail = choice.source === 'saved' ? 'Chosen on this page.' : fromFile
      }
      break
    case 'missing': {
      const many = tracing.missing.length > 1
      warn = true
      headline = `Traces are set to go to ${tracing.tool.label}, but none are sent: ${joinAnd(tracing.missing)} ${many ? 'are' : 'is'} missing.`
      detail = `Fill ${many ? 'them' : 'it'} in on the ${tracing.tool.label} card, or choose another tool.`
      break
    }
    case 'unknown':
      warn = true
      headline = `${setting} is "${tracing.value}", which names no tracing tool, so no traces are sent.`
      detail = "Choose a tool below, or fix it in the server's settings file."
      break
  }
  return (
    <div
      role="status"
      className={cn(
        'rounded-lg border px-4 py-3 text-sm',
        warn
          ? 'border-amber-500/40 bg-amber-50 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200'
          : 'bg-card',
      )}
    >
      <div>{headline}</div>
      <div className={cn('text-xs mt-0.5', warn ? '' : 'text-muted-foreground')}>{detail}</div>
    </div>
  )
}

function RecentRunsCard({ runs }: { runs: TracedRunRow[] }) {
  const tz = useUserTimezone()
  const [q, setQ] = useState('')
  const needle = q.trim().toLowerCase()
  const visible = needle ? runs.filter((r) => r.runId.toLowerCase().includes(needle)) : runs

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-baseline gap-x-3 gap-y-1 space-y-0">
        <CardTitle className="text-lg">Recent runs</CardTitle>
        <span className="text-xs text-muted-foreground">
          The {runs.length === 1 ? 'newest run' : `${runs.length} newest runs`}. Open one to see each step the agents took.
        </span>
      </CardHeader>
      <CardContent className="space-y-3">
        <SearchField
          value={q}
          onChange={setQ}
          placeholder="Search recent runs…"
          aria-label="Search recent runs by id"
          className="w-56 max-w-full"
          inputClassName="text-xs h-8 font-mono"
        />
        {runs.length === 0 ? (
          <p className="text-sm text-muted-foreground">No runs yet.</p>
        ) : visible.length === 0 ? (
          <p className="text-sm text-muted-foreground">No recent run matches that id.</p>
        ) : (
          <div className="overflow-x-auto">
            <Table aria-label="Runs with traces">
              <TableHeader>
                <TableRow>
                  <TableHead>Run</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Tests</TableHead>
                  <TableHead>Finished</TableHead>
                  <TableHead>Trace</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((r) => {
                  const total = r.testsPassed + r.testsFailed + r.testsSkipped
                  const ok = r.testsFailed === 0
                  return (
                    <TableRow key={r.runId}>
                      <TableCell className="font-mono text-xs text-muted-foreground" title={r.runId}>
                        {r.runId.slice(0, 8)}
                      </TableCell>
                      <TableCell>{r.runType ? runTypeDisplayLabel(r.runType) : 'Run'}</TableCell>
                      <TableCell className={ok ? 'text-success' : 'text-destructive'}>
                        {ok ? '✓' : '✕'} {r.testsPassed}/{total}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {formatRelativeTime(new Date(r.completedAt), tz)}
                      </TableCell>
                      <TableCell>
                        <TraceCell row={r} />
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

/** "Open in <tool>", or why there is no link: the run saved no trace,
 * or its tool cannot build one here (tracing off, or that tool's
 * settings gone). */
function TraceCell({ row }: { row: TracedRunRow }) {
  if (row.traceLink) {
    return (
      <a
        href={row.traceLink.url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
      >
        Open in {row.traceLink.label} <ExternalLink className="h-3.5 w-3.5" />
      </a>
    )
  }
  if (!row.hasTrace) return <span className="text-muted-foreground">No trace saved</span>
  return <span className="text-muted-foreground">—</span>
}

function joinAnd(items: string[]): string {
  return joinWith(items, 'and')
}

function joinWith(items: string[], word: string): string {
  if (items.length <= 1) return items.join('')
  if (items.length === 2) return `${items[0]} ${word} ${items[1]}`
  return `${items.slice(0, -1).join(', ')} ${word} ${items[items.length - 1]}`
}
