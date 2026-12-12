import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useWorkspacePath } from '@/hooks/useWorkspacePath'
import { ChevronRight, FileText, Pause, Play, Trash2, Calendar, Pencil } from 'lucide-react'
import { TriggerAttribution } from '@/components/TriggerAttribution'
import {
  Button,
  Badge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  ToggleButton,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
} from '@/components/ui'
import { testRunsAPI, testSuitesAPI, variantsAPI, scheduledRunsAPI, replayTemplatesAPI, runTemplatesAPI, runTitle } from '@/lib/api'
import { formatDate, formatDateTime, formatDuration, formatRelativeTime } from '@/lib/utils'
import { runStatusWord } from '@/lib/runPhases'
import { useAppContext } from '@/hooks/useAppContext'
import { useLiveRun, describeCurrentTest } from '@/hooks/useLiveRun'
import { RunSummaryStats } from '@/components/RunSummaryStats'
import { ReplayTemplateDialog } from '@/components/ReplayTemplateDialog'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { ActivityLog } from '@/components/ActivityLog'
import { ResizablePanels } from '@/components/ResizablePanels'
import { RunResultRows, statusIcon } from '@/components/RunResultRows'
import type { TestRun, TestSuite } from '@/types'
import { runSummaryHasFailure } from '@ottotester/shared-types'

/**
 * The Runs page, started over for each workspace.
 *
 * Everything the page holds belongs to one workspace: the run, suite and
 * schedule lists, the selected run, an open schedule dialog, the live run
 * card. Keying the page on the workspace gives a switch a fresh copy, which
 * loads the new workspace and reattaches to a run going there, as opening
 * the page does. Without the key the page stays open across a switch and
 * keeps the old workspace's lists, because its first load runs once.
 *
 * The key is the app context's workspace, not the address's. The picker
 * changes the address first and the context only after looking the
 * workspace up, and the context is what the API calls are sent for. Keyed
 * on the address, the fresh copy's first load could still go to the old
 * workspace.
 *
 * An answer for the old workspace lands on the old copy, which is gone, so
 * it changes nothing. That covers every write the page makes, including
 * ones added later, which a counter checked before each write would not.
 * Leaving the old copy detaches its run card without stopping the run.
 */
export default function Results() {
  const { workspaceId } = useAppContext()
  return <WorkspaceResults key={workspaceId} />
}

function WorkspaceResults() {
  const { selectedAppId, selectedVariantId, apps, appsLoaded } = useAppContext()
  /** The workspace has no app yet: its app list has loaded and is empty.
   * An empty list that is still loading says nothing. */
  const noApps = appsLoaded && apps.length === 0

  /** The run on the card: one a button on the Tests page just started, or
   * one already going. This page watches runs and does not start them;
   * every way to start one is on the Tests page. `useLiveRun` owns the
   * socket and the run-state reducer, and Stop. */
  const liveRun = useLiveRun()

  /** Reattach to a run already in flight, so landing here mid-run shows it
   * rather than an idle page.
   *
   * `?run=` is set by the buttons on the Tests page, which know the id of
   * the run they just started. Without it this attaches to whichever run
   * the active list returns first, so with two going it could show the
   * other one. */
  const [searchParams] = useSearchParams()
  const wantedRunId = searchParams.get('run') ?? undefined
  useEffect(() => {
    void liveRun.resume(selectedAppId, selectedVariantId, wantedRunId)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount only
  }, [])

  /** Select a run once it finishes, so the pane below answers what it
   * produced.
   *
   * Keyed on the run id rather than a status transition: a page opened with
   * `?run=` on a run that ALREADY finished must select it too, and that
   * never transitions — it arrives terminal. Selecting the same id
   * twice is a no-op, so the effect is safe to re-enter.
   *
   * It lives here rather than in `useLiveRun` because selection is this
   * page's business; the hook is shared and deliberately owns no rendering.
   */
  const finishedRunId =
    liveRun.run && liveRun.run.status !== 'running' ? liveRun.run.id : null
  useEffect(() => {
    if (!finishedRunId) return
    let cancelled = false
    void (async () => {
      await loadData()
      if (!cancelled) setSelectedRunId(finishedRunId)
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- on the id only
  }, [finishedRunId])

  const wp = useWorkspacePath()
  const tz = useUserTimezone()
  const [tab, setTab] = useState<'completed' | 'scheduled'>('completed')
  const [variantNames, setVariantNames] = useState<Record<string, string>>({})
  const [runs, setRuns] = useState<TestRun[]>([])
  const [suites, setSuites] = useState<TestSuite[]>([])
  const [schedules, setSchedules] = useState<any[]>([])
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  /** Whether the operator expanded the past-runs list while a run is on the
   * card. Collapsed by default whenever a current run is showing; a
   * click opens the two-pane browser without dismissing the run. Reset on
   * Dismiss so the next run starts collapsed again. */
  const [historyExpanded, setHistoryExpanded] = useState(false)
  const [confirmDialog, setConfirmDialog] = useState<{ message: string; onConfirm: () => void } | null>(null)
  const [editingSchedule, setEditingSchedule] = useState<any>(null)
  // The scheduler-pool run-setting the schedule being edited owns.
  // Loaded when Edit is pressed so the dialog can seed its Settings tab.
  const [editingScheduleTemplate, setEditingScheduleTemplate] = useState<any>(null)

  useEffect(() => {
    // A failed load leaves the lists empty. It is logged, not thrown, so it
    // does not escape as an unhandled error.
    loadData().catch((err) => console.error('[Results] loading runs failed:', err))
  }, [])

  async function loadData() {
    const [runsResponse, suitesData, schedulesData] = await Promise.all([
      testRunsAPI.getAll(),
      testSuitesAPI.getAll(),
      scheduledRunsAPI.getAll(),
    ])
    setRuns(runsResponse.runs)
    setSuites(suitesData)
    setSchedules(schedulesData)
  }

  const filteredRuns = selectedAppId
    ? runs.filter((r) => r.applicationId === selectedAppId)
    : runs

  const selectedRun = runs.find((r) => r.id === selectedRunId)

  /** While a run is on the card, the past-runs list collapses to a strip so the
   * current run stays the focus. Expanding it, or dismissing the run,
   * restores the two-pane browser. Only the completed tab collapses — the
   * scheduled tab is not about runs. */
  const collapseCompleted = tab === 'completed' && !!liveRun.run && !historyExpanded

  function getVariantName(variantId: string): string {
    return variantNames[variantId] ?? 'Unknown'
  }

  useEffect(() => {
    if (selectedAppId) {
      variantsAPI.getByApp(selectedAppId).then((variants) => {
        const names: Record<string, string> = {}
        for (const v of variants) names[v.id] = v.name
        setVariantNames(names)
      })
    }
  }, [selectedAppId])

  function getRunLabel(run: TestRun): string {
    return runTitle(run, run.testSuiteId ? suites.find((s) => s.id === run.testSuiteId)?.name : undefined)
  }

  /** The suites a run on this variant can use. `suites` holds the whole
   * workspace so past runs of any variant keep their suite's name; the
   * Which tests list must not offer another variant's suite, because its
   * tests belong to a different app. */
  function suitesForVariant(variantId: string): TestSuite[] {
    return suites.filter((s) => s.variantId === variantId)
  }

  // Run/test status icons come from `statusIcon` in RunResultRows now, so the
  // card rows, the pane rows, and the run-list all read a status the same way
  // from one place.

  function getRunStatus(run: TestRun): 'passed' | 'failed' | 'running' | 'unknown' {
    if (run.status === 'running') return 'running'
    // A failed sign-in or setup step makes the run failed, though the
    // counts leave it out: the rule the CI status and the alert use too.
    if (run.status === 'completed') return runSummaryHasFailure(run.summary) ? 'failed' : 'passed'
    return 'unknown'
  }

  const appVariantIds = new Set(Object.keys(variantNames))
  const filteredSchedules = selectedAppId
    ? schedules.filter((s: any) => appVariantIds.has(s.variantId))
    : schedules

  async function toggleSchedulePause(id: string) {
    await scheduledRunsAPI.togglePause(id)
    const updated = await scheduledRunsAPI.getAll()
    setSchedules(updated)
  }

  function deleteSchedule(s: any) {
    setConfirmDialog({
      message: 'Delete this schedule?',
      onConfirm: async () => {
        await scheduledRunsAPI.delete(s._id)
        // Each schedule owns its scheduler-pool run-setting; remove it
        // too so unused settings don't pile up. Guard against a shared row
        // (defensive — the create flow makes one per schedule), and treat a
        // failed delete as benign: an unused run-setting never runs on its own.
        const others = schedules.filter((x: any) => x._id !== s._id && x.templateId === s.templateId)
        if (s.templateId && others.length === 0) {
          await replayTemplatesAPI.delete(s.templateId).catch(() => {})
        }
        const updated = await scheduledRunsAPI.getAll()
        setSchedules(updated)
      },
    })
  }

  /** Edit a schedule: load the scheduler-pool run-setting it owns so
   * the dialog can seed its Settings tab, then open the Run Suite dialog in
   * edit-schedule mode (settings + timetable). */
  async function openEditSchedule(s: any) {
    try {
      const rows = await runTemplatesAPI.listForVariant(s.variantId, 'scheduler') as any[]
      const tmpl = rows.find(r => r.id === s.templateId)
      if (!tmpl) return // no owning run-setting to edit (should not happen for a schedule made here)
      setEditingScheduleTemplate(tmpl)
      setEditingSchedule(s)
    } catch {
      // A failed load leaves the dialog closed rather than opening it empty.
    }
  }

  function describeFrequency(s: any): string {
    // Schedule has its OWN timezone (what tz the schedule runs in —
    // distinct from the user's display tz). Shadow naming the local
    // is fine; we only use this for the human-readable suffix.
    const scheduleTz = (s.timezone || '').replace(/_/g, ' ')
    switch (s.frequency) {
      // The start date is a calendar day, saved as UTC midnight of the
      // day picked. Reading it in UTC names that day in every zone; the
      // viewer's zone would show the day before anywhere west of UTC.
      case 'once': return `Once on ${formatDate(s.startDate, 'UTC')}`
      case 'daily': return `Daily · ${scheduleTz}`
      case 'weekly': {
        const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
        const dayList = (s.daysOfWeek || []).map((d: number) => days[d]).join(', ')
        return `Weekly (${dayList}) · ${scheduleTz}`
      }
      case 'cron': return `${s.cronExpression} · ${scheduleTz}`
      default: return s.frequency
    }
  }

  // The look these tabs had as plain buttons. An unpicked tab keeps its gray
  // text on hover, which the shared tab's own style would darken.
  const tabClass = (t: string) =>
    `px-4 py-1.5 text-sm font-medium rounded-md transition-colors ${tab === t ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted hover:text-muted-foreground'}`

  const liveCard = liveRun.run && (
    <div data-testid="live-run" className="flex-none rounded-lg border border-primary/30 bg-primary/5 px-4 py-3 space-y-2">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <p className="text-sm font-medium">
          {liveRun.run.status === 'running'
            ? `Running${liveRun.currentTest
              ? ` — ${describeCurrentTest(liveRun.currentTest)}`
              : liveRun.phase ? ` — ${liveRun.phase}` : ''}…`
            : `Run ${runStatusWord(liveRun.run.status)}`}
        </p>
        <div className="flex items-center gap-2">
          {liveRun.run.status === 'running' && (
            <Button variant="destructive" size="sm" onPress={() => { void liveRun.stop() }}>
              Stop
            </Button>
          )}
          {/* The card is the single detail surface for the current
              run, so its own report button lives here again, shown once
              there are tests to report. It had moved
              to the pane to avoid two buttons; the pane now collapses
              beside the card, so there is one button, and it is here. */}
          {liveRun.run.status !== 'running' && liveRun.run.summary && liveRun.run.summary.total > 0 && (
            <Button
              variant="outline"
              size="sm"
              href={wp(`/runs/${liveRun.run!.id}/report`)}
            >
              <FileText className="h-3.5 w-3.5 mr-1" />
              Detailed test results
            </Button>
          )}
          <Button variant="ghost" size="sm" onPress={() => { setHistoryExpanded(false); liveRun.reset(); void loadData() }}>
            Dismiss
          </Button>
        </div>
      </div>
      {/* What it produced, filling in as tests land. The bar
          below cannot tell you this: it tracks phase advancement, not
          pass and fail. The figures stay after the run ends — hiding
          them then would take the number away at the moment it
          becomes final. */}
      {liveRun.run.summary && <RunSummaryStats summary={liveRun.run.summary} results={liveRun.run.results} withoutResult={liveRun.run.cleanupWithoutResult} />}
      {/* The backend's own percentage — it tracks per-phase advancement,
          which a client-side count of finished tests cannot. */}
      <div className="h-1.5 rounded-full bg-primary/15 overflow-hidden">
        <div className="h-full bg-primary transition-all" style={{ width: `${liveRun.progressPct}%` }} />
      </div>
      {/* Per-test outcomes on the card as they land, so the
          current run's detail lives here rather than only in the pane.
          Same rows the past-run detail renders (RunResultRows). */}
      <RunResultRows results={liveRun.run.results} />
      <ActivityLog logs={liveRun.run.logs} runId={liveRun.run.id} isRunning={liveRun.run.status === 'running'} phase={liveRun.phase ?? undefined} />
    </div>
  )

  return (
    // The dialogs sit after the tabs, not inside them: React Aria builds the
    // tab row from everything inside the tabs that is not in a panel, so a
    // dialog there gave its own tabs to this page's tab row.
    <>
    <Tabs defaultValue="completed" value={tab} onValueChange={(v) => setTab(v as typeof tab)} className="flex flex-col h-[calc(100dvh-3.5rem)]">
      <div className="px-6 pt-6 pb-3 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Runs</h1>
          <p className="text-sm text-muted-foreground">
            Review past test run results and schedules
          </p>
        </div>
        {/* Completed or scheduled runs: two views of the page, so tabs. */}
        <TabsList aria-label="Runs" className="flex h-auto gap-1 bg-muted/50 p-1 rounded-lg text-current">
          <TabsTrigger value="completed" className={`shadow-none ${tabClass('completed')}`}>
            Completed{filteredRuns.length > 0 ? ` (${filteredRuns.length})` : ''}
          </TabsTrigger>
          <TabsTrigger value="scheduled" className={`shadow-none ${tabClass('scheduled')}`}>
            Scheduled{filteredSchedules.length > 0 ? ` (${filteredSchedules.length})` : ''}
          </TabsTrigger>
        </TabsList>
      </div>
      {/* The live run and the list SHARE what is left of the viewport.
          The card used to sit above this boundary in a block that
          neither shrank nor scrolled, so a run's log — around 490px of it —
          pushed the list down to a sliver. The list scrolls internally, so
          the page itself did not scroll and the rows below the fold could
          not be reached at all. Worst right after starting a run, which is
          exactly when a test button sends you here.

          The row scrolls, the card takes its natural height, and the list
          has a floor. On a tall window nothing scrolls here at all; on a
          short one the row does, so both are always reachable. The card is
          deliberately NOT capped with its own scrollbar — it already has
          one inside the log, and two nested scrollbars in one card is a
          worse answer than scrolling the row. */}
      {/* Each tab's panel holds the live run card and that tab's list. The
          card sits inside the panel, not beside it: React Aria builds the
          tab list from everything inside Tabs that isn't in a panel, so a
          table there (the run log) was taken for part of the tab list and
          crashed the page. Only the open panel is drawn, so there is one
          card at a time, as before. */}
      <TabsContent value="scheduled" className="mt-0 flex-1 min-h-0 px-6 pb-6 flex flex-col gap-3 overflow-y-auto">
        {liveCard}
        <div data-testid="run-list" className={collapseCompleted ? 'flex-none' : 'flex-1 min-h-[14rem]'}>
        <div className="h-full">
          <div className="h-full border rounded-lg overflow-auto p-4 space-y-6">
            <div className="space-y-2">
            {filteredSchedules.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
                <Calendar className="h-10 w-10 mb-3" />
                <p className="text-sm">No scheduled runs</p>
                <p className="text-xs mt-1">Open a suite in Tests and press Run Suite → When → Schedule to add one.</p>
              </div>
            ) : (
              filteredSchedules.map((s: any) => (
                <div key={s._id} className="flex items-center gap-3 p-3 rounded-lg border bg-card">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-sm">{s.templateName}</span>
                      <Badge variant={s.status === 'active' ? 'statusOk' : 'statusOff'}>
                        {s.status}
                      </Badge>
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {getVariantName(s.variantId)} · {describeFrequency(s)}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {s.nextRunAt ? `Next: ${formatDateTime(s.nextRunAt, 'absolute', tz)}` : 'No next run'}
                      {s.lastRunAt && ` · Last: ${formatRelativeTime(s.lastRunAt, tz)}`}
                    </p>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    <Button variant="ghost" size="icon-sm" onPress={() => { void openEditSchedule(s) }} title="Edit">
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon-sm" onPress={() => toggleSchedulePause(s._id)} title={s.status === 'active' ? 'Pause' : 'Resume'}>
                      {s.status === 'active' ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                    </Button>
                    <Button variant="ghost" size="icon-sm" onPress={() => deleteSchedule(s)} title="Delete">
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ))
            )}
            </div>
          </div>
        </div>
        </div>
      </TabsContent>
      <TabsContent value="completed" className="mt-0 flex-1 min-h-0 px-6 pb-6 flex flex-col gap-3 overflow-y-auto">
        {liveCard}
        <div data-testid="run-list" className={collapseCompleted ? 'flex-none' : 'flex-1 min-h-[14rem]'}>
        <div className="h-full">
        {collapseCompleted ? (
          /* A run is on the card, so the past-runs list is a strip
             that keeps the focus on the current run. Clicking it opens the
             two-pane browser without dismissing the run; Dismiss (or no run)
             expands it back on its own. */
          <Button
            variant="bare"
            type="button"
            onPress={() => setHistoryExpanded(true)}
            className="w-full flex items-center gap-2 rounded-lg border bg-card px-4 py-3 text-left hover:bg-muted/50 transition-colors"
          >
            <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
            <span className="font-medium text-sm">
              Past runs{filteredRuns.length > 0 ? ` (${filteredRuns.length})` : ''}
            </span>
            <span className="text-xs text-muted-foreground ml-1">Click to browse earlier runs</span>
          </Button>
        ) : (
        <div className="h-full border rounded-lg overflow-hidden">
          <ResizablePanels
            defaultWidth={320}
            minWidth={240}
            maxWidth={450}
            left={
              <div className="flex flex-col h-full">
                {/* The run count used to sit here and the tab above already
                    says "Completed (10)". Two counts of the same thing, and
                    neither is the one you came for. */}
                <div className="flex-1 overflow-y-auto">
                  {/* The empty case is a row in the list it belongs to. Runs
                      start from the Tests page, so it points there. With no
                      app, there is nothing to start yet. */}
                  {filteredRuns.length === 0 && (
                    <p className="p-4 text-sm text-muted-foreground text-center">
                      {noApps ? 'No runs yet.' : 'No runs yet. Start one from the Tests page.'}
                    </p>
                  )}
                  {filteredRuns.map((run) => (
                    // The run shown on the right: pressed while it's shown.
                    <ToggleButton
                      key={run.id}
                      pressed={selectedRunId === run.id}
                      insetFocus
                      onPressedChange={() => setSelectedRunId(run.id)}
                      className={`block w-full p-3 text-left border-b border-border/50 transition-colors ${
                        selectedRunId === run.id ? 'bg-primary/10 border-l-2 border-l-primary' : 'hover:bg-muted/50'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        {statusIcon(getRunStatus(run))}
                        <div className="flex-1 min-w-0">
                          <p className="font-medium text-sm truncate">{getRunLabel(run)}</p>
                          <p className="text-xs text-muted-foreground truncate">
                            {getVariantName(run.variantId)}
                          </p>
                        </div>
                        <span className="text-xs text-muted-foreground shrink-0">
                          {formatRelativeTime(run.startedAt, tz)}
                        </span>
                      </div>
                      {run.summary && (
                        <div className="mt-1.5 flex gap-2 text-xs pl-6">
                          <span className="text-success">{run.summary.passed} passed</span>
                          {run.summary.failed > 0 && (
                            <span className="text-destructive">{run.summary.failed} failed</span>
                          )}
                        </div>
                      )}
                      {/* Run-history attribution. Shown only for
                          Option A runs fired by a TriggerRule — heuristic:
                          buildMetadata present with repoIdentifier. Manual
                          and Option-B CI-YAML runs don't have buildMetadata. */}
                      <TriggerAttribution buildMetadata={run.buildMetadata} />
                    </ToggleButton>
                  ))}
                </div>
              </div>
            }
            right={
              !selectedRun || (liveRun.run && selectedRun.id === liveRun.run.id) ? (
                /* Deliberately empty. Two reasons land here:
                   no run is selected — "Select a run to view details" told the
                   operator to do the thing they were already doing; OR the
                   selected run IS the one on the current-run card, whose detail
                   already lives there, so showing it again would be two panes
                   for one run. Other past runs open here normally. */
                <div className="h-full" />
              ) : (
                <div className="overflow-y-auto h-full p-4 space-y-4">
                  {/* Run Header */}
                  <div className="flex items-start justify-between">
                    <div>
                      <h2 className="text-base font-semibold">{getRunLabel(selectedRun)}</h2>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {getVariantName(selectedRun.variantId)} · {formatDateTime(selectedRun.startedAt, 'absolute', tz)}
                        {selectedRun.duration && ` · ${formatDuration(selectedRun.duration)}`}
                      </p>
                    </div>
                    {selectedRun.summary && selectedRun.summary.total > 0 && (
                      <Button
                        variant="outline"
                        size="sm"
                        // Routes to RunReport.tsx, which iframes the
                        // Playwright HTML report — the rich per-test
                        // detail surface (steps with trace timeline,
                        // before/after DOM snapshots, errors, network
                        // log, screenshots, videos). Replaces the
                        // chevron-expansion panel that used to live
                        // on each test row but never had its data
                        // pipeline wired (executor.ts hardcodes
                        // `steps: []` on streaming results), so every
                        // expansion fell through to "No details
                        // available." The Playwright HTML report is
                        // the strictly-richer source that already
                        // worked end-to-end.
                        href={wp(`/runs/${selectedRun.id}/report`)}
                      >
                        <FileText className="h-3.5 w-3.5 mr-1" />
                        Detailed test results
                      </Button>
                    )}
                  </div>

                  {selectedRun.summary && <RunSummaryStats summary={selectedRun.summary} results={selectedRun.results} withoutResult={selectedRun.cleanupWithoutResult} />}

                  {/* Results List — single-line rows, the same ones the
                      current-run card renders (RunResultRows). The
                      richer per-test detail (steps, trace, screenshots) is the
                      "Detailed test results" report linked above; the streaming
                      executor only emits {title, status, duration}, so these
                      rows are the outcome, not an expandable trace. */}
                  <RunResultRows results={selectedRun.results} />

                  {/* Activity Log */}
                  <ActivityLog runId={selectedRun.id} isRunning={selectedRun.status === 'running'} />
                </div>
              )
            }
          />
        </div>
        )}
        </div>
        </div>
      </TabsContent>
    </Tabs>

      {editingSchedule && editingScheduleTemplate && (
        <ReplayTemplateDialog
          template={editingScheduleTemplate}
          variantId={editingSchedule.variantId}
          applicationId={selectedAppId}
          suites={suitesForVariant(editingSchedule.variantId)}
          schedulable
          editingSchedule={editingSchedule}
          onClose={() => {
            setEditingSchedule(null)
            setEditingScheduleTemplate(null)
          }}
          onSaved={() => { scheduledRunsAPI.getAll().then(setSchedules) }}
        />
      )}

      <Dialog open={!!confirmDialog} onOpenChange={() => setConfirmDialog(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Confirm Delete</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <p className="text-sm text-muted-foreground">{confirmDialog?.message}</p>
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onPress={() => setConfirmDialog(null)}>Cancel</Button>
            <Button variant="destructive" onPress={() => { confirmDialog?.onConfirm(); setConfirmDialog(null) }}>Delete</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
