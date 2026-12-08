/**
 * Per-run drill-down CONTENT (relocated to the admin tier; shown in a right
 * Drawer over the Analytics page). It used to be a standalone
 * `/admin/analytics/runs/:runId` page with a bespoke back arrow that
 * dropped the operator's filters.
 *
 * Renders the runMetrics rollup, the Plan/Test/Heal quality radars, the
 * per-agent breakdown (with the model each agent ran), per-test scores,
 * and retrieved hints. A run's trace link is not here: trace links live
 * on Global Admin → Observability. The Drawer host
 * (`Analytics.tsx`) supplies the header + close affordance and owns the
 * `?run=<id>` URL state; this component is just the body, keyed on the
 * `runId` it's handed.
 *
 * Data: `/api/admin/bi/runs/:runId`, gated by `requireSuperadmin` — only
 * reachable from the superadmin-only Analytics surface.
 */
import { useState } from 'react'
import { CostSourceNote } from '@/components/bi/qualityReport/shared'
import { CostEstimateNote } from '@/components/bi/CostEstimateNote'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown, ChevronRight, Info } from 'lucide-react'
import { biAPI, runTypeDisplayLabel, type RetrievedHintEntry, type RetrievedHintRow, type RunDrillDownPayload } from '@/lib/api'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { cn, formatLocalDateTime } from '@/lib/utils'
import { Tooltip } from '@/components/ui/tooltip'
import { Disclosure, DisclosurePanel, DisclosureTrigger, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui'
import { badgeVariants } from '@/components/ui/badge'
import { DimensionRadar, type RadarAxis } from '@/components/bi/DimensionRadar'
import { DimensionLegend } from '@/components/bi/qualityCharts/DimensionLegend'
import { getDimensionDefinition } from '@/components/bi/qualityCharts/dimensionDefinitions'

export function RunDrillDownContent({ runId }: { runId: string }) {
  const tz = useUserTimezone()

  const query = useQuery<RunDrillDownPayload | null>({
    queryKey: ['bi', 'runDrillDown', runId],
    queryFn: () => biAPI.runDrillDown(runId),
    enabled: Boolean(runId),
  })

  if (query.isLoading) return <div className="text-sm text-muted-foreground">Loading…</div>
  if (query.isError) {
    return (
      <div className="text-destructive text-sm">
        Failed to load: {query.error instanceof Error ? query.error.message : 'unknown error'}
      </div>
    )
  }
  if (!query.data) {
    return (
      <div className="text-muted-foreground text-sm">
        No analytics found for run <code className="bg-muted px-1.5 py-0.5 rounded text-xs">{runId}</code>. Older runs may pre-date the BI rollup.
      </div>
    )
  }

  const { runMetrics, scoreSummary, scores, hintsRetrieved, planRadar, healRadar, agentModels } = query.data
  const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`

  // Whether the healer ran at all — a different fact from whether any
  // heal was scored. Heal scores only exist for attempts where
  // the healer claimed a fix, so a healer that ran, tried and landed
  // nothing has none. The card used to read that absence as "the healer
  // didn't run", which is exactly backwards on the run that matters
  // most: one where the healer burned real money and failed. The
  // per-agent rollup already on this page knows the difference.
  const healerRan = Boolean(runMetrics.byAgent?.healer)

  // How many of the plan's tests got a script, only when the run saved
  // both counts: a Resume, a plan-only run and older runs have neither,
  // and their card stays as it was. A plan with no tests has nothing to
  // say "of".
  const { testsPlanned, testsWritten } = query.data
  const written = testsPlanned != null && testsWritten != null && testsPlanned > 0
    ? { planned: testsPlanned, written: testsWritten }
    : null

  return (
    <div className="space-y-6">
      {/* Run identity */}
      <div className="rounded-lg border bg-card p-4">
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
          <Cell label="Run type" value={runKindLabel(runMetrics.runType)} />
          <Cell label="Started" value={formatLocalDateTime(runMetrics.startedAt, tz)} />
          <Cell label="Completed" value={formatLocalDateTime(runMetrics.completedAt, tz)} />
          <Cell label="Pipeline wall time" value={`${(runMetrics.pipelineWallMs / 1000).toFixed(1)}s`} />
          <Cell label="Playwright runtime" value={`${(runMetrics.playwrightRuntimeMs / 1000).toFixed(1)}s`} />
          <Cell
            label="Tests"
            value={`${runMetrics.testsPassed}P · ${runMetrics.testsFailed}F · ${runMetrics.testsSkipped}S · ${runMetrics.testsErrored}E`}
          />
          <Cell label="Total cost" value={dollars(runMetrics.totalCostCents)} />
          <Cell label="Total tokens" value={runMetrics.totalTokens.toLocaleString()} />
        </div>
        {/* Beneath the grid rather than inside the Total cost cell: one
            quarter of the drawer's width would squeeze both lines. The
            per-agent "as billed" / "estimated" tags below stay; they say
            where one figure came from, this says what all of them are. */}
        <CostEstimateNote className="mt-3" />
      </div>

      {/* Quality radars — Plan / Test / Heal, same card treatment,
          ordered to match the pipeline (plan → generate → heal), the
          same order the Analytics tabs use. Each renders only when that
          stage was audited; otherwise it holds its place with a plain
          state. */}
      <div>
        <h3 className="text-sm font-medium mb-3">Quality</h3>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <QualityCard
            title="Plan quality"
            accent="#a78bfa"
            composite={planRadar ? planRadar.pqi : null}
            sub="PQI · plan audited"
            emptyState="Plan wasn't audited for this run."
            // Leftmost card in the right-side drawer — open popovers
            // rightward so they aren't clipped on the left.
            infoAlign="start"
            dims={planRadar ? [
              { name: 'objectiveCompletion', value: planRadar.objectiveCompletion },
              { name: 'oracleQuality', value: planRadar.oracleQuality },
              { name: 'stepExecutability', value: planRadar.stepExecutability },
            ] : null}
          />
          <QualityCard
            title="Generation quality"
            accent="#38bdf8"
            composite={scoreSummary.testCount > 0 ? Math.round(scoreSummary.tqi) : null}
            sub={`mean TQI · ${scoreSummary.testCount} ${scoreSummary.testCount === 1 ? 'test' : 'tests'} scored`}
            note={written ? <WrittenOfPlanned {...written} /> : undefined}
            // Nothing was scored because none of the planned tests got a
            // script. When a sign-in script was scored, the card keeps its
            // score and the note says "0 of N written" instead.
            emptyState={written?.written === 0
              ? (written.planned === 1
                ? "The planned test wasn't written, so there's nothing to score."
                : `None of the ${written.planned} planned tests were written, so there's nothing to score.`)
              : 'No test scores for this run.'}
            dims={[
              { name: 'behaviorCorrectness', value: scoreSummary.perDimension.behaviorCorrectness },
              { name: 'assertionQuality', value: scoreSummary.perDimension.assertionQuality },
              { name: 'flakeResistance', value: scoreSummary.perDimension.flakeResistance },
              { name: 'locatorStrategy', value: scoreSummary.perDimension.locatorStrategy },
              { name: 'maintainability', value: scoreSummary.perDimension.maintainability },
            ]}
          />
          <QualityCard
            title="Heal quality"
            accent="#fbbf24"
            composite={healRadar ? Math.round(healRadar.hqi) : null}
            sub={healRadar ? `mean HQI · ${healRadar.healCount} heal${healRadar.healCount === 1 ? '' : 's'}` : ''}
            emptyState={healerRan
              ? 'The healer ran on this run but never landed a fix, so there is nothing to score.'
              : 'Nothing failed in this run, so the healer never ran.'}
            dims={healRadar ? [
              { name: 'intentPreservation', value: healRadar.intentPreservation },
              { name: 'repairCorrectness', value: healRadar.repairCorrectness },
              { name: 'oraclePreservation', value: healRadar.oraclePreservation },
              { name: 'patchMinimality', value: healRadar.patchMinimality },
            ] : null}
          />
        </div>
      </div>

      {/* Per-agent breakdown — canonical pipeline order
          (planner → generator → healer → ...); any agents we
          don't recognize sort after, alphabetically. Stable
          order makes the table scannable across runs. */}
      <div className="rounded-lg border bg-card p-4">
        <h3 className="text-sm font-medium mb-3">By agent</h3>
        <div className="overflow-x-auto">
          <Table aria-label="By agent" containerClassName="overflow-visible">
            <TableHeader className="text-xs">
              <TableRow>
                {['Agent', 'Model', 'Iters', 'Input', 'Output', 'Cache R / W', 'Cost', 'Duration'].map((h) => (
                  <TableHead key={h} className={HEAD}>{h}</TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {orderAgents(Object.keys(runMetrics.byAgent)).map(agent => {
                const row = runMetrics.byAgent[agent]
                return (
                  <TableRow key={agent} id={agent} className={ROW}>
                    <TableCell className={cn(CELL, 'font-mono')}>{agent}</TableCell>
                    <TableCell className={cn(CELL, 'font-mono text-xs text-muted-foreground')}>
                      {agentModels[agent] ?? '—'}
                    </TableCell>
                    <TableCell className={CELL}>{row.iters}</TableCell>
                    <TableCell className={CELL}>{row.promptTokens.toLocaleString()}</TableCell>
                    <TableCell className={CELL}>{row.completionTokens.toLocaleString()}</TableCell>
                    <TableCell className={CELL}>
                      {row.cacheReadTokens.toLocaleString()} / {row.cacheWriteTokens.toLocaleString()}
                    </TableCell>
                    <TableCell className={CELL}>
                      {dollars(row.costCents)}
                      {/* Where this agent's figure came from. Three
                          states: an agent can use several models in a run and
                          they need not agree. */}
                      <CostSourceNote source={row.costSource} />
                    </TableCell>
                    <TableCell className={CELL}>{formatAgentDuration(row.durationMs)}</TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      </div>

      {/* Per-test scores */}
      {scores.length > 0 && (
        <div className="rounded-lg border bg-card p-4">
          <h3 className="text-sm font-medium mb-3">Per-test scores</h3>
          <div className="overflow-x-auto">
            <PerTestScoresTable scores={scores} />
          </div>
        </div>
      )}

      {/* Retrieved hints — what the agent's RAG/topk returned per
          healer/generator call during this run. One row per
          retrieval; topk and rag columns side-by-side so cross-
          ranker disagreement is visible. Expand a row to see the
          hint bodies. */}
      {hintsRetrieved && hintsRetrieved.length > 0 && (
        <div className="rounded-lg border bg-card p-4">
          <h3 className="text-sm font-medium mb-3">
            Retrieved hints <span className="text-xs text-muted-foreground font-normal ml-1">({hintsRetrieved.length})</span>
          </h3>
          <RetrievedHintsList rows={hintsRetrieved} />
        </div>
      )}
    </div>
  )
}

function RetrievedHintsList({ rows }: { rows: RetrievedHintRow[] }) {
  return (
    <div className="space-y-2">
      {rows.map(row => (
        <RetrievedHintsRow key={row.id} row={row} />
      ))}
    </div>
  )
}

function RetrievedHintsRow({ row }: { row: RetrievedHintRow }) {
  const [open, setOpen] = useState(false)
  const Icon = open ? ChevronDown : ChevronRight
  const phaseColor = row.agentPhase === 'healer' ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300' : 'bg-blue-500/10 text-blue-700 dark:text-blue-300'
  return (
    <Disclosure expanded={open} onExpandedChange={setOpen} className="border rounded-md">
      <DisclosureTrigger className="flex items-center gap-2 w-full p-2 text-left hover:bg-muted/40 transition-colors">
        <Icon className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
        <span className={`px-1.5 py-0.5 rounded text-xs ${phaseColor}`}>{row.agentPhase}</span>
        <span className="text-xs text-muted-foreground tabular-nums whitespace-nowrap">
          overlap {row.overlap}
        </span>
        {row.ragSkipped && (
          <span className="px-1.5 py-0.5 rounded text-xs bg-muted text-muted-foreground">rag skipped</span>
        )}
        {row.ragFailed && (
          <span
            className="px-1.5 py-0.5 rounded text-xs bg-destructive/10 text-destructive"
            title={row.ragFailureReason ?? undefined}
          >
            rag failed
          </span>
        )}
        <span className="text-sm truncate flex-1 text-muted-foreground" title={row.queryText}>
          {row.queryText.split('\n')[0]}
        </span>
      </DisclosureTrigger>
      <DisclosurePanel className="border-t p-3 grid grid-cols-1 md:grid-cols-2 gap-4">
        <HintColumn title="topk" entries={row.topkHints} />
        <HintColumn title="rag" entries={row.ragHints} />
      </DisclosurePanel>
    </Disclosure>
  )
}

function HintColumn({ title, entries }: { title: string; entries: Array<RetrievedHintEntry & { score?: number; rank?: number }> }) {
  return (
    <div>
      <div className="text-xs font-medium text-muted-foreground mb-2">{title}</div>
      {entries.length === 0 ? (
        <div className="text-xs text-muted-foreground italic">(none)</div>
      ) : (
        <ol className="space-y-1 text-sm">
          {entries.map((h, idx) => (
            <li key={`${h.id}-${idx}`} className="flex gap-2">
              <span className="text-muted-foreground tabular-nums w-6 text-right flex-shrink-0">
                {h.rank ?? idx + 1}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate">
                  {h.category && <span className="text-muted-foreground">[{h.category}] </span>}
                  {h.element && <span>{h.element}: </span>}
                  {h.pattern || h.antipattern || h.id}
                </div>
                {h.score !== undefined && (
                  <div className="text-xs text-muted-foreground tabular-nums">score {h.score.toFixed(3)}</div>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

/** The run's kind in the words the rest of the app uses, "Generation"
 * or "Replay". The analytics store keeps it as a plain string, so
 * anything else, or nothing, shows a dash rather than a raw value. */
function runKindLabel(runType: string | undefined): string {
  return runType === 'discovery' || runType === 'replay' ? runTypeDisplayLabel(runType) : '—'
}

function Cell({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="font-medium">{value}</div>
    </div>
  )
}

/**
 * "1 of 4 written" under the Generation quality score: how many of the
 * plan's tests got a script. Amber when some didn't, since the score
 * averages only the scripts that were written; gray when all did.
 */
function WrittenOfPlanned({ planned, written }: { planned: number; written: number }) {
  const short = written < planned
  const tip = planned === 1
    ? `The plan had 1 test, and the generator ${written === 0 ? "didn't write a script for it" : 'wrote a script for it'}. The score above covers only the scripts it wrote.`
    : `The plan had ${planned} tests, and the generator wrote scripts for ${written === 0 ? 'none' : written} of them. The score above covers only the scripts it wrote.`
  return (
    // Amber when the generator wrote fewer scripts than planned, else gray.
    <span className={cn(badgeVariants({ variant: short ? 'statusWarn' : 'statusOff' }), 'self-start mb-1 text-xs')}>
      {written} of {planned} written
      <Tooltip content={tip} triggerLabel="About the tests written" align="start">
        <Info className="h-3 w-3" />
      </Tooltip>
    </span>
  )
}

/** One quality stage card in the drill-down's Quality row:
 * composite (0–100) + a 0–4 dimension radar + the per-dimension
 * numbers. When the stage wasn't audited (`composite`/`dims` null) the
 * card holds its place with a plain-language empty state rather than an
 * empty chart. The radar axes use the same shared labels as the legend
 * below it, which also carries each dimension's V/V tag, weight,
 * score, and a hover description. A dimension whose value is null shows
 * "N/A" and is dropped from the radar (see DimensionRadar). */
function QualityCard({
  title,
  accent,
  composite,
  sub,
  note,
  emptyState,
  dims,
  infoAlign = 'end',
}: {
  title: string
  accent: string
  composite: number | null
  sub: string
  /** Shown under `sub`, with the score. */
  note?: React.ReactNode
  emptyState: string
  dims: Array<{ name: string; value: number | null | undefined }> | null
  /** Which way the legend's info popovers open. The leftmost card (Plan)
   * sits at the drawer's left edge, so it passes `start` to open
   * rightward and avoid clipping; the others keep the default leftward
   * `end`. (tooltips were cut off on the left.) */
  infoAlign?: 'start' | 'center' | 'end'
}) {
  const available = composite !== null && dims !== null
  const radarAxes: RadarAxis[] = (dims ?? []).map((d) => ({
    name: getDimensionDefinition(d.name)?.label ?? d.name,
    value: d.value,
  }))
  return (
    <div className="rounded-lg border bg-card p-4 flex flex-col">
      <div className="flex items-baseline justify-between">
        <span className="text-sm font-semibold" style={{ color: accent }}>{title}</span>
        {available && (
          <span className="text-2xl font-bold">
            {composite}
            <span className="text-xs text-muted-foreground font-semibold">/100</span>
          </span>
        )}
      </div>
      {available ? (
        <>
          <div className="text-xs text-muted-foreground mb-1">{sub}</div>
          {note}
          <DimensionRadar axes={radarAxes} color={accent} />
          {/* Meaning legend — each dimension's full label,
              validation/verification tag, weight, this run's score, and
              an info icon revealing the plain-language description.
              Replaces the old name→value list; the meaning now lives on
              the screen, not only in the ADR. */}
          <DimensionLegend
            dimensionIds={dims!.map((d) => d.name)}
            values={Object.fromEntries(dims!.map((d) => [d.name, d.value]))}
            accent={accent}
            align={infoAlign}
          />
        </>
      ) : (
        <div className="flex-1 flex items-center justify-center text-center text-xs text-muted-foreground py-10 px-2">
          {emptyState}
        </div>
      )}
    </div>
  )
}

/** Canonical agent order matching the pipeline (planner →
 * generator → healer → ...). Unknown agents fall through to the
 * end of the table in alphabetical order so they're visible
 * rather than silently dropped. */
const AGENT_ORDER = ['planner', 'generator', 'healer', 'auditor', 'extractor', 'scanner', 'embedding'] as const

function orderAgents(agents: readonly string[]): string[] {
  const known = AGENT_ORDER.filter(a => agents.includes(a))
  const unknown = agents.filter(a => !AGENT_ORDER.includes(a as (typeof AGENT_ORDER)[number])).sort()
  return [...known, ...unknown]
}

/**
 * How long an agent ran — or a dash when nobody measured it.
 *
 * A zero here is not "instant". Runs recorded before this column was
 * filled in for every agent carry `0`, and an agent that only dispatched
 * tools has no span to time. Printing `0.0s` for those states the table
 * measured something it never did, which is the whole defect this
 * column was fixed for — so a falsy value renders as an em dash.
 */
function formatAgentDuration(durationMs: number | undefined): string {
  if (!durationMs) return '—'
  return `${(durationMs / 1000).toFixed(1)}s`
}

/** Pivot the flat scores array into one row per test × dimension
 * columns. Filters out the anti-pattern flag entries because they're
 * 0/1 booleans and clutter the dimension columns; we surface them
 * separately as badges. Per-test dimension values render as raw
 * integers (0–4) for the dimension columns and as integer for TQI
 * (the backend stores it as int after the weighted formula). The
 * TQI-summary cells format means with toFixed(2); per-test cells
 * stay as-stored. */
/** The drill-down's two tables keep their tighter spacing and plain rows. */
const HEAD = 'h-auto px-0 py-2 pr-4 font-bold'
const CELL = 'p-0 py-2 pr-4'
const ROW = 'hover:bg-transparent'

function PerTestScoresTable({ scores }: { scores: RunDrillDownPayload['scores'] }) {
  const DIMENSIONS = ['tqi', 'behaviorCorrectness', 'assertionQuality', 'flakeResistance', 'locatorStrategy', 'maintainability'] as const
  const FLAGS = ['emptyAssertion', 'urlRegexOr', 'silentSkipGuard', 'wholePageVisible', 'cantFail', 'caughtCheck', 'signInPageCheck'] as const
  // Plain words for the newer flags, the same labels the quality report and
  // its CSV use. The older three keep the names they already show.
  const FLAG_LABEL: Partial<Record<typeof FLAGS[number], string>> = {
    wholePageVisible: 'whole page visible',
    cantFail: "check that can't fail",
    caughtCheck: 'failure caught',
    signInPageCheck: 'sign-in page check',
  }

  const byTest = new Map<string, Record<string, number>>()
  for (const s of scores) {
    const row = byTest.get(s.testName) ?? {}
    row[s.dimension] = s.value
    byTest.set(s.testName, row)
  }

  return (
    <Table aria-label="Per-test scores" containerClassName="overflow-visible">
      <TableHeader className="text-xs">
        <TableRow>
          <TableHead className={HEAD}>Test</TableHead>
          {DIMENSIONS.map(d => (
            <TableHead key={d} className={HEAD}>{d}</TableHead>
          ))}
          <TableHead className={HEAD}>Flags</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {Array.from(byTest.entries()).map(([testName, row]) => (
          <TableRow key={testName} id={testName} className={ROW}>
            <TableCell className={cn(CELL, 'font-mono')}>{testName}</TableCell>
            {DIMENSIONS.map(d => (
              <TableCell key={d} className={CELL}>
                {row[d] !== undefined ? row[d] : '—'}
              </TableCell>
            ))}
            <TableCell className={CELL}>
              {FLAGS.filter(f => row[f] === 1).map(f => (
                <span key={f} className="inline-block mr-1 px-1.5 py-0.5 rounded text-xs bg-destructive/10 text-destructive">
                  {FLAG_LABEL[f] ?? f}
                </span>
              ))}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
