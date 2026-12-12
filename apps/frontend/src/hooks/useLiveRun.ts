/**
 * One live run: start it, watch it, stop it.
 *
 * **Why this exists.** All of this lived inside `TestRunner`, which was the
 * only page that could start a run. Slice 3a puts start controls on Runs too,
 * and that page loads once with no socket — so without extracting first, the
 * second caller would have meant a second copy of the WebSocket wiring and the
 * run-state reducer. Two copies of a socket lifecycle is exactly the kind of
 * duplication that drifts silently: one gets a bug fix, the other does not.
 *
 * Deliberately extracted with the logic moved VERBATIM, so the refactor can be
 * reviewed as behavior-neutral. Anything that looks odd here almost certainly
 * looked odd before; this is not the change that fixes it.
 *
 * **What it owns.** The run being watched, its phase, the backend's progress
 * percentage, and the socket. Not the templates, not the page chrome, not the
 * results rendering — those stay with whichever page renders them, because
 * they differ per page and this does not.
 *
 * **Reattach on mount.** `resume()` asks the server for an already-running run
 * and re-subscribes to it. Without it, a reload mid-run left the operator on a
 * page that looked idle while the run carried on server-side.
 *
 * **The page watches; the server records.** The server saves a run's status,
 * results and timing as the run goes. This hook only listens. When its socket
 * drops it reconnects on its own, quietly, and never saves the run as failed:
 * a dropped connection says nothing about the run. It used to, and runs that
 * were still going, or had already passed, were saved as failed with a wrong
 * start time.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  createWebSocketConnection,
  getActiveRuns,
  getTestRunStatus,
  cancelTestRun as apiCancelTestRun,
  triggerRun,
  testRunsAPI,
  type TestRunProgress,
  type TestRunPhase,
  type CurrentTest,
} from '@/lib/api'
import { allRunLogs } from '@/lib/runLogs'
import type { TestRun, PlanCategoryName } from '@/types'

/** The run's status as the UI models it.
 *
 * Not a narrowing — `TestRunProgress.status` is already a subset of
 * `TestRun.status`, which also has `'pending'`. What it guarantees is
 * that anything not terminal reads as running, INCLUDING a value the
 * wire type does not declare: that type is a hand-written mirror of the
 * server's, and a run that arrived as `'pending'` would otherwise stop
 * the card saying "Running…" while the run was still going.
 *
 * Written once because a second reader was added — attaching to a
 * named run maps the same field — and two copies of a mapping is how
 * the two drift. */
function toStatus(progress: TestRunProgress): TestRun['status'] {
  return progress.status === 'completed' ? 'completed'
    : progress.status === 'failed' ? 'failed'
      : progress.status === 'cancelled' ? 'cancelled' : 'running'
}

/** Progress results → the local `TestRun.results` shape. Shared by the resume
 * path and the live-progress path, which built the same object twice. */
function toResults(progress: TestRunProgress): TestRun['results'] {
  return progress.results.map((r) => ({
    id: r.id,
    runId: r.runId,
    category: r.category as PlanCategoryName,
    name: r.name,
    status: r.status,
    steps: r.steps.map((s) => ({
      id: s.id,
      name: s.name,
      status: s.status as 'pending' | 'running' | 'passed' | 'failed' | 'skipped',
      duration: s.duration,
      error: s.error,
    })),
    duration: r.duration,
    error: r.error,
    screenshot: r.screenshot,
    // Only the fields the page reads: a live copy also carries its own
    // steps and screenshot, and fields the server never saves, so a label
    // reads the same before and after a reload.
    ...(r.copies ? { copies: r.copies.map(({ copy, copyFor, status, duration }) => ({ copy, copyFor, status, duration })) } : {}),
    ...(r.cleanup ? { cleanup: r.cleanup } : {}),
  }))
}

/**
 * The run's log lines after a live message, or null when the message starts
 * past the lines the page has, so some were missed. A live message carries
 * only the lines its socket hasn't had, and `logsFrom` says which line it
 * starts at, counted over the run's whole log. The page keeps its first
 * `logsFrom` lines and puts the new ones after: a line it already has is
 * replaced, never shown twice. A message with no `logsFrom` (the run read
 * whole, or an older server) is the whole log, unless it holds fewer lines
 * than the page: a run's log never shrinks, so a shorter whole read is a run
 * that has left the server's memory, which reads back with no lines. The
 * page keeps what it has rather than show an empty log.
 *
 * Lines are numbered by place because the server only ever adds to a run's
 * log. A line the page added itself, such as its own note that the run was
 * canceled, is replaced by the server's lines from that place on: the
 * server's log is the record.
 */
export function mergeLiveLogs(prev: TestRun['logs'], progress: TestRunProgress): TestRun['logs'] | null {
  const from = progress.logsFrom
  if (from === undefined) return progress.logs.length < prev.length ? prev : toLogs(progress)
  if (from > prev.length) return null
  return [...prev.slice(0, from), ...toLogs(progress)]
}

/**
 * A run read whole, its log included. A run still in the server's memory
 * comes back with every line. A finished run that has left it comes back
 * with no lines (its lines are saved apart), so they are read through the
 * saved log reader (`allRunLogs`). That way a run that ended while the page
 * was disconnected still ends with its whole log. If that read fails, the
 * run comes back as the server gave it, and the page keeps what it has
 * (`mergeLiveLogs`).
 */
async function readRunWhole(runId: string): Promise<TestRunProgress | null> {
  const progress = await getTestRunStatus(runId)
  if (!progress || toStatus(progress) === 'running' || progress.logs.length > 0) return progress
  try {
    const saved = await allRunLogs(runId)
    return { ...progress, logs: saved as TestRunProgress['logs'] }
  } catch {
    return progress
  }
}

/** Progress logs → local logs. Same duplication as above. */
function toLogs(progress: TestRunProgress): TestRun['logs'] {
  return progress.logs.map((l) => ({
    timestamp: new Date(l.timestamp),
    level: l.level,
    message: l.message,
    details: l.details,
    agent: l.agent,
    ...(l.words ? { words: l.words } : {}),
  }))
}

export interface StartRunOptions {
  /** Plain-language name for the kind of run, used in the opening log line.
   * The caller owns this because it is the caller that knows which button was
   * pressed. */
  label?: string
  /** The URL the run targets, logged so the operator can confirm at a glance
   * that it went where they expected. Optional: a caller that does not know it
   * simply omits the line. */
  targetUrl?: string
  /** Per-run candidate picks. Passed straight through. */
  pickedCandidateIds?: string[]
  /** Settings for THIS run only, from a run-settings
   * dialog opened by Run rather than from a list. Passed straight
   * through; the saved template is not touched. */
  settingsOverride?: Record<string, unknown>
  /** Stamped onto the local run row. The server owns the authoritative
   * record; these are what the page needs to scope its own view before the
   * first progress message arrives. */
  applicationId?: string
  variantId?: string
}

export interface LiveRun {
  run: TestRun | null
  phase: TestRunPhase | null
  /** The test the run is working on right now, or null. Null whenever the
   * run is not running, or is in a step other than the one that named the
   * test, so a test the server forgot to clear is never shown. */
  currentTest: CurrentTest | null
  /** A start is in flight. Callers disable their controls on this OR on the
   * run being 'running' — the first covers the window before the POST
   * resolves, the second everything after. */
  starting: boolean
  /** 0–100. Pinned to 100 once the run reaches a terminal state, because the
   * backend stops sending updates and a bar frozen at 87% reads as stuck. */
  progressPct: number
  /** Start a run from a saved template. Returns the server's run id, or null
   * if it never started. The server generates the id and pre-creates the row;
   * the socket subscribes to THAT id, never a client-invented one. */
  start: (templateId: string, opts?: StartRunOptions) => Promise<string | null>
  stop: () => Promise<void>
  reset: () => void
  /** Reattach to a run already in flight. Safe to call on mount. */
  resume: (applicationId: string, variantId: string, wantedRunId?: string) => Promise<void>
}

/** The step each kind of current test belongs to. */
const ACTIVITY_PHASE: Record<CurrentTest['activity'], TestRunPhase> = {
  writing: 'generating',
  running: 'executing',
  fixing: 'healing',
  checking: 'verifying',
}

/** What each kind of current test is called on the card. */
const ACTIVITY_WORDS: Record<CurrentTest['activity'], string> = {
  writing: 'writing',
  running: 'running',
  fixing: 'fixing',
  checking: 'checking the fix to',
}

/** The live run card's words for the test in progress, for example
 * `writing "Sign in" (1 of 2)`. */
export function describeCurrentTest(test: CurrentTest): string {
  return `${ACTIVITY_WORDS[test.activity]} "${test.name}" (${test.position} of ${test.total})`
}

/** Wait before the first reconnect attempt, doubled after each failure. */
const RECONNECT_FIRST_MS = 1000
/** The longest wait between reconnect attempts. */
const RECONNECT_MAX_MS = 30_000

export function useLiveRun(): LiveRun {
  const [run, setRun] = useState<TestRun | null>(null)
  const [phase, setPhase] = useState<TestRunPhase | null>(null)
  const [currentTest, setCurrentTest] = useState<CurrentTest | null>(null)
  const [backendProgressPct, setBackendProgressPct] = useState(0)
  const wsRef = useRef<WebSocket | null>(null)
  /** True from the moment `start` is called until the POST settles.
   *
   * A ref, not state, and deliberately: `setState` does not apply until after
   * the handler returns, so two clicks in the same tick would both see the old
   * value and both fire. Callers disable their buttons on `run.status`, which
   * only becomes 'running' after the POST resolves — leaving a window on a slow
   * network where a second click starts a second run. Runs cost money, so the
   * guard belongs here rather than in each caller's button. */
  const startingRef = useRef(false)
  const [starting, setStarting] = useState(false)

  /** Which attach is current. `start`, `resume`, `reset`, `stop` and unmount
   * each replace it, and work that waited on the server checks it before
   * acting, so a reply that lands after the page moved on does nothing.
   * Canceling the request instead would not cover a reply already on its
   * way. */
  const attachRef = useRef(0)
  /** The `resume` in flight, so a second call for the same run joins it
   * rather than opening a second socket. In the dev build React runs the
   * page's mount code twice, which is how the page used to attach twice. */
  const pendingResumeRef = useRef<{ key: string; token: number; promise: Promise<void> } | null>(null)
  /** The run whose live updates the hook wants, while it is still going.
   * Cleared when the run ends, is stopped, or is replaced. A socket that
   * drops while this names its run is reconnected; any other close is
   * expected and ignored. */
  const liveRunIdRef = useRef<string | null>(null)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reconnectAttemptRef = useRef(0)
  /** How many of the run's log lines the page has from the server, so a live
   * message that starts past them is caught before it is used. Reset by
   * every whole read of the run and by a new run. */
  const serverLogCountRef = useRef(0)

  /** Drop the socket and any pending reconnect, and make every attach in
   * flight stale. The socket is detached before it is closed, so its own
   * close event finds it is no longer current and does nothing. */
  const detach = useCallback(() => {
    attachRef.current += 1
    serverLogCountRef.current = 0
    pendingResumeRef.current = null
    liveRunIdRef.current = null
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current)
    reconnectTimerRef.current = null
    reconnectAttemptRef.current = 0
    const ws = wsRef.current
    wsRef.current = null
    ws?.close()
  }, [])

  // A socket outlives the component unless it is told not to. Without this, a
  // page that mounts and unmounts a few times leaks one connection each time.
  useEffect(() => () => detach(), [detach])

  const handleProgress = useCallback((runId: string, progress: TestRunProgress) => {
    // The run has ended: nothing more to listen for. The server has already
    // saved its final state, so the page saves nothing.
    if (toStatus(progress) !== 'running' && liveRunIdRef.current === runId) liveRunIdRef.current = null
    setPhase(progress.phase ?? null)
    setCurrentTest(progress.currentTest ?? null)
    setBackendProgressPct(progress.progress ?? 0)
    // A whole read never lowers the count: a shorter one is a run that left
    // the server's memory, and the page keeps its lines (`mergeLiveLogs`).
    serverLogCountRef.current = progress.logsFrom === undefined
      ? Math.max(serverLogCountRef.current, progress.logs.length)
      : progress.logsFrom + progress.logs.length
    setRun((prev) => {
      // Ignore a message for a run this hook is not watching — the socket can
      // outlive a switch between runs.
      if (!prev || prev.id !== runId) return prev
      return {
        ...prev,
        status: toStatus(progress),
        results: toResults(progress),
        // Checked before this runs (`subscribe`), so null means a run the
        // page switched away from: keep what it shows.
        logs: mergeLiveLogs(prev.logs, progress) ?? prev.logs,
        summary: progress.summary,
        // Carry the phases + planned/generated counts so the live
        // summary can swap to Planned/Generated for a non-execution run.
        ranPhases: progress.ranPhases,
        plannedCount: progress.plannedCount,
        generatedCount: progress.generatedCount,
        errorReason: progress.errorReason,
        cleanupWithoutResult: progress.cleanupWithoutResult,
      }
    })
  }, [])

  // `subscribe` and `reconnect` call each other, so `reconnect` is reached
  // through a ref rather than a dependency.
  const reconnectRef = useRef<(runId: string, token: number) => void>(() => {})

  const subscribe = useCallback((runId: string, token: number) => {
    const old = wsRef.current
    wsRef.current = null
    old?.close()
    liveRunIdRef.current = runId
    // Each handler acts only while its own socket is the current one. A
    // socket the hook replaced or closed reports nothing.
    const onDrop = () => {
      if (wsRef.current !== ws) return
      wsRef.current = null
      ws.close()
      if (liveRunIdRef.current === runId) reconnectRef.current(runId, token)
    }
    const ws: WebSocket = createWebSocketConnection(
      runId,
      (p: TestRunProgress) => {
        if (wsRef.current !== ws) return
        reconnectAttemptRef.current = 0
        // Lines were missed: drop this socket. The reconnect reads the run
        // whole, then opens a new socket, whose first message has every line.
        if (p.logsFrom !== undefined && p.logsFrom > serverLogCountRef.current) {
          onDrop()
          return
        }
        handleProgress(runId, p)
      },
      onDrop,
      onDrop,
    )
    wsRef.current = ws
  }, [handleProgress])

  /** Listen to a run again after its socket dropped. Asks the server where
   * the run is first, so updates missed while disconnected are not lost,
   * and so a run that ended meanwhile shows how it ended. Keeps trying,
   * waiting longer each time, until it succeeds or the page moves on. The
   * run's saved status is never touched. */
  const reconnect = useCallback((runId: string, token: number) => {
    const delay = Math.min(RECONNECT_FIRST_MS * 2 ** reconnectAttemptRef.current, RECONNECT_MAX_MS)
    reconnectAttemptRef.current += 1
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null
      void (async () => {
        if (attachRef.current !== token) return
        let progress: TestRunProgress | null
        try {
          progress = await readRunWhole(runId)
        } catch {
          if (attachRef.current === token) reconnect(runId, token)
          return
        }
        if (attachRef.current !== token) return
        // The server no longer knows the run. Nothing left to listen to.
        if (!progress) { liveRunIdRef.current = null; return }
        handleProgress(runId, progress)
        if (toStatus(progress) === 'running') subscribe(runId, token)
      })()
    }, delay)
  }, [handleProgress, subscribe])
  reconnectRef.current = reconnect

  /** Attach to a run already in flight.
   *
   * `wantedRunId` is for the caller who KNOWS which run it wants — it was
   * just started, and the id came back from the trigger. Without it this
   * picks whichever run the active list happens to return first, which
   * with two runs going is a coin flip. A named run is also
   * attached to whatever its status, because the caller has the id: a run
   * that finished between the trigger and this page mounting should still
   * be shown, not silently dropped.
   *
   * A second call for the same run, while the first is still waiting or
   * already listening, does nothing. */
  const resume = useCallback((applicationId: string, variantId: string, wantedRunId?: string) => {
    const key = `${applicationId}|${variantId}|${wantedRunId ?? ''}`
    const pending = pendingResumeRef.current
    if (pending && pending.key === key && pending.token === attachRef.current) return pending.promise
    if (wantedRunId && wsRef.current && liveRunIdRef.current === wantedRunId) return Promise.resolve()

    detach()
    const token = attachRef.current
    const promise = (async () => {
      let runId = wantedRunId
      if (!runId) {
        const activeRunIds = await getActiveRuns()
        if (attachRef.current !== token || activeRunIds.length === 0) return
        runId = activeRunIds[0]
      }
      const progress = await readRunWhole(runId)
      if (attachRef.current !== token || !progress) return
      if (!wantedRunId && progress.status !== 'running') return

      serverLogCountRef.current = progress.logs.length
      setRun({
        id: runId,
        applicationId,
        variantId,
        testSuiteId: '',
        templateId: '',
        status: toStatus(progress),
        results: toResults(progress),
        logs: toLogs(progress),
        summary: progress.summary,
        ranPhases: progress.ranPhases,
        plannedCount: progress.plannedCount,
        generatedCount: progress.generatedCount,
        errorReason: progress.errorReason,
        cleanupWithoutResult: progress.cleanupWithoutResult,
        // Not the run's real start, which the page does not know. Never
        // saved: the page saves only a run's status (`testRunsAPI.setStatus`).
        startedAt: new Date(),
      })
      setPhase(progress.phase ?? null)
      setCurrentTest(progress.currentTest ?? null)
      // A finished run is shown, not listened to.
      if (toStatus(progress) === 'running') subscribe(runId, token)
    })()
    pendingResumeRef.current = { key, token, promise }
    return promise
  }, [detach, subscribe])

  const start = useCallback(async (templateId: string, opts: StartRunOptions = {}) => {
    if (startingRef.current) return null
    startingRef.current = true
    setStarting(true)
    // The new run replaces whatever was attached, and owns the token from
    // here. If the page resets, unmounts or attaches elsewhere before the
    // server answers, the run still starts but this page does not listen.
    detach()
    const token = attachRef.current
    // The server owns the run id. It loads the template, pre-creates
    // the row, starts the run, and returns the id; the socket subscribes to
    // THAT one. A client-invented id used to race the server's, so the socket
    // listened on a channel nobody broadcast to and the row the server updated
    // was not the row the UI was watching.
    let started: TestRun | null = null
    try {
      const { runId } = await triggerRun(templateId, {
        ...(opts.pickedCandidateIds?.length ? { pickedCandidateIds: opts.pickedCandidateIds } : {}),
        ...(opts.settingsOverride ? { settingsOverride: opts.settingsOverride } : {}),
      })
      if (attachRef.current !== token) return runId
      started = {
        id: runId,
        applicationId: opts.applicationId ?? '',
        variantId: opts.variantId ?? '',
        testSuiteId: '',
        templateId,
        status: 'running',
        results: [],
        logs: [
          { timestamp: new Date(), level: 'info', message: `Starting ${opts.label ?? 'run'}…` },
          ...(opts.targetUrl ? [{ timestamp: new Date(), level: 'info' as const, message: `Target: ${opts.targetUrl}` }] : []),
        ],
        startedAt: new Date(),
      }
      setRun(started)
      setPhase(null)
      setCurrentTest(null)
      setBackendProgressPct(0)
      subscribe(runId, token)
      return runId
    } catch (error) {
      if (attachRef.current !== token) return null
      const message = error instanceof Error ? error.message : 'Failed to start test run'
      // Two failure shapes, and they need different handling. If `started` is
      // set the server DID create a row, so it has to be marked failed or it
      // sits "running" forever. If not, there is no server state and the
      // failure is local only.
      if (started) {
        const failed: TestRun = {
          ...started,
          status: 'failed',
          logs: [...started.logs, { timestamp: new Date(), level: 'error', message }],
          completedAt: new Date(),
        }
        void testRunsAPI.setStatus(failed.id, 'failed')
        setRun(failed)
      } else {
        setRun({
          id: `local-${Date.now()}`,
          applicationId: opts.applicationId ?? '',
          variantId: opts.variantId ?? '',
          testSuiteId: '',
          templateId,
          status: 'failed',
          results: [],
          logs: [
            { timestamp: new Date(), level: 'info', message: `Starting ${opts.label ?? 'run'}…` },
            { timestamp: new Date(), level: 'error', message },
          ],
          startedAt: new Date(),
          completedAt: new Date(),
        })
      }
      return null
    } finally {
      startingRef.current = false
      setStarting(false)
    }
  }, [detach, subscribe])

  const stop = useCallback(async () => {
    detach()
    setRun((prev) => {
      if (!prev) return prev
      void (async () => {
        try { await apiCancelTestRun(prev.id) } catch { /* best effort */ }
      })()
      const stopped: TestRun = {
        ...prev,
        status: 'cancelled',
        completedAt: new Date(),
        logs: [...prev.logs, { timestamp: new Date(), level: 'warn', message: 'Test run canceled by user' }],
      }
      void testRunsAPI.setStatus(stopped.id, 'cancelled')
      return stopped
    })
  }, [detach])

  const reset = useCallback(() => {
    detach()
    setRun(null)
    setPhase(null)
    setCurrentTest(null)
    setBackendProgressPct(0)
  }, [detach])

  const terminal = run?.status === 'completed' || run?.status === 'failed' || run?.status === 'cancelled'
  return {
    run,
    phase,
    currentTest: !terminal && run && currentTest && ACTIVITY_PHASE[currentTest.activity] === phase ? currentTest : null,
    starting,
    progressPct: terminal ? 100 : backendProgressPct,
    start,
    stop,
    reset,
    resume,
  }
}
