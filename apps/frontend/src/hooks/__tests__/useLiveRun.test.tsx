/**
 * `useLiveRun`.
 *
 * The hook centralizes the socket lifecycle and the run-state reduction for
 * every page that can start a run, so a regression here breaks all of them at
 * once. It had no coverage when first extracted (Copilot review).
 *
 * The cases below are the ones where being wrong is expensive or invisible:
 * starting twice costs real money, a leaked socket is silent, and a progress
 * bar frozen short of 100 reads as a stuck run.
 */
import { renderHook, act, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const api = vi.hoisted(() => ({
  triggerRun: vi.fn(),
  getActiveRuns: vi.fn(),
  getTestRunStatus: vi.fn(),
  allRunLogs: vi.fn(),
  createWebSocketConnection: vi.fn(),
  setStatus: vi.fn(),
  cancel: vi.fn(),
}))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  triggerRun: api.triggerRun,
  getActiveRuns: api.getActiveRuns,
  getTestRunStatus: api.getTestRunStatus,
  createWebSocketConnection: api.createWebSocketConnection,
  cancelTestRun: api.cancel,
  testRunsAPI: { setStatus: api.setStatus },
}))

vi.mock('@/lib/runLogs', () => ({ allRunLogs: api.allRunLogs }))

const { useLiveRun } = await import('../useLiveRun')

/** A progress payload with only the fields the hook reads. */
function progress(over: Record<string, unknown> = {}) {
  return { results: [], logs: [], status: 'running', progress: 40, ...over }
}

beforeEach(() => {
  api.triggerRun.mockReset().mockResolvedValue({ runId: 'run-1' })
  api.getActiveRuns.mockReset().mockResolvedValue([])
  api.getTestRunStatus.mockReset().mockResolvedValue(null)
  api.allRunLogs.mockReset().mockResolvedValue([])
  api.setStatus.mockReset().mockResolvedValue(undefined)
  api.cancel.mockReset().mockResolvedValue(undefined)
  api.createWebSocketConnection.mockReset().mockReturnValue({ close: vi.fn() })
})

describe('useLiveRun', () => {
  it('subscribes to the id the SERVER returned, never a local one', async () => {
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })

    expect(api.createWebSocketConnection).toHaveBeenCalledTimes(1)
    expect(api.createWebSocketConnection.mock.calls[0][0]).toBe('run-1')
    expect(result.current.run?.id).toBe('run-1')
  })

  it('refuses a second start while the first is still in flight', async () => {
    // Runs cost money. Two clicks in one tick used to start two runs, because
    // callers disable on `run.status`, which is not set until the POST
    // resolves.
    let release: (v: { runId: string }) => void = () => {}
    api.triggerRun.mockReturnValue(new Promise(r => { release = r }))

    const { result } = renderHook(() => useLiveRun())
    let first: Promise<string | null> = Promise.resolve(null)
    let second: Promise<string | null> = Promise.resolve(null)
    act(() => {
      first = result.current.start('tpl-1')
      second = result.current.start('tpl-1')
    })
    await act(async () => { release({ runId: 'run-1' }); await first; await second })

    expect(api.triggerRun).toHaveBeenCalledTimes(1)
    expect(await second).toBeNull()
  })

  it('reports `starting` so callers can disable before the POST resolves', async () => {
    let release: (v: { runId: string }) => void = () => {}
    api.triggerRun.mockReturnValue(new Promise(r => { release = r }))

    const { result } = renderHook(() => useLiveRun())
    let p: Promise<string | null> = Promise.resolve(null)
    act(() => { p = result.current.start('tpl-1') })
    await waitFor(() => expect(result.current.starting).toBe(true))

    await act(async () => { release({ runId: 'run-1' }); await p })
    expect(result.current.starting).toBe(false)
  })

  it('pins progress to 100 once the run is terminal', async () => {
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })

    const onProgress = api.createWebSocketConnection.mock.calls[0][1] as (p: unknown) => void
    act(() => { onProgress(progress({ progress: 40 })) })
    expect(result.current.progressPct).toBe(40)

    // A bar left at 40% after the run finishes reads as stuck: the backend
    // stops sending once it reaches a terminal state.
    act(() => { onProgress(progress({ status: 'completed', progress: 40 })) })
    expect(result.current.progressPct).toBe(100)
  })

  it('reattaches to a run already in flight', async () => {
    api.getActiveRuns.mockResolvedValue(['run-9'])
    api.getTestRunStatus.mockResolvedValue(progress({ status: 'running' }))

    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.resume('app-1', 'v-1') })

    expect(result.current.run?.id).toBe('run-9')
    expect(api.createWebSocketConnection.mock.calls[0][0]).toBe('run-9')
  })

  it('does not reattach when nothing is running', async () => {
    api.getActiveRuns.mockResolvedValue(['run-9'])
    api.getTestRunStatus.mockResolvedValue(progress({ status: 'completed' }))

    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.resume('app-1', 'v-1') })

    expect(result.current.run).toBeNull()
    expect(api.createWebSocketConnection).not.toHaveBeenCalled()
  })

  it('closes the socket on unmount', async () => {
    // Silent when wrong: the page looks fine and one connection leaks per
    // mount.
    const close = vi.fn()
    api.createWebSocketConnection.mockReturnValue({ close })

    const { result, unmount } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })
    unmount()

    expect(close).toHaveBeenCalled()
  })

  it('ignores progress from the socket of a run it has moved on from', async () => {
    // The guard is `prev.id !== runId`. A socket for an earlier run can still
    // deliver after the operator starts another one, and without the guard a
    // stale message would overwrite the run actually being watched. Reaching
    // it needs TWO subscriptions and the OLD callback — the first version of
    // this test fired the current run's own callback and proved nothing
    // (Copilot and Codex both).
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })
    const staleOnProgress = api.createWebSocketConnection.mock.calls[0][1] as (p: unknown) => void

    api.triggerRun.mockResolvedValue({ runId: 'run-2' })
    await act(async () => { await result.current.start('tpl-2') })
    expect(result.current.run?.id).toBe('run-2')

    // run-1's socket reports failure long after we stopped watching it.
    act(() => { staleOnProgress(progress({ status: 'failed' })) })

    expect(result.current.run?.id).toBe('run-2')
    expect(result.current.run?.status).toBe('running')
  })
})

/** A socket the fake connection hands out, with the handlers the hook gave
 * it, so a test can make it deliver, error or close. */
interface FakeSocket {
  runId: string
  close: ReturnType<typeof vi.fn>
  progress: (p: unknown) => void
  error: () => void
  closed: () => void
}

function trackSockets(): FakeSocket[] {
  const sockets: FakeSocket[] = []
  api.createWebSocketConnection.mockImplementation(
    (runId: string, onProgress: (p: unknown) => void, onError: (e: Error) => void, onClose: () => void) => {
      const ws: FakeSocket = {
        runId,
        close: vi.fn(),
        progress: onProgress,
        error: () => onError(new Error('WebSocket connection error')),
        closed: onClose,
      }
      sockets.push(ws)
      return ws
    },
  )
  return sockets
}

function deferred<T>() {
  let resolve: (v: T) => void = () => {}
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

describe('useLiveRun and its connection', () => {
  afterEach(() => { vi.useRealTimers() })

  it('ignores the close of a socket it replaced itself', async () => {
    const sockets = trackSockets()
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })
    api.triggerRun.mockResolvedValue({ runId: 'run-2' })
    await act(async () => { await result.current.start('tpl-2') })

    act(() => { sockets[0].error(); sockets[0].closed() })

    expect(result.current.run?.id).toBe('run-2')
    expect(result.current.run?.status).toBe('running')
    expect(api.setStatus).not.toHaveBeenCalled()
    expect(api.getTestRunStatus).not.toHaveBeenCalled()
  })

  it('attaches once when the page attaches twice, whichever reply lands first', async () => {
    // The dev build runs the Runs page's mount code, undoes it, and runs it
    // again. That is an attach, a reset of the hook, and a second attach,
    // with both requests still out. (StrictMode does not repeat effects in
    // this test environment, so the sequence is driven by hand.)
    for (const order of ['first-reply-first', 'second-reply-first'] as const) {
      api.createWebSocketConnection.mockReset()
      const sockets = trackSockets()
      const replies = [deferred<unknown>(), deferred<unknown>()]
      let call = 0
      api.getTestRunStatus.mockReset().mockImplementation(() => replies[call++].promise)
      const { result, unmount } = renderHook(() => useLiveRun())

      let first: Promise<void> = Promise.resolve()
      let second: Promise<void> = Promise.resolve()
      act(() => {
        first = result.current.resume('app-1', 'v-1', 'run-9')
        result.current.reset()
        second = result.current.resume('app-1', 'v-1', 'run-9')
      })
      expect(call).toBe(2)
      const [a, b] = order === 'first-reply-first' ? [replies[0], replies[1]] : [replies[1], replies[0]]
      await act(async () => { a.resolve(progress()); await a.promise })
      await act(async () => { b.resolve(progress()); await b.promise; await first; await second })

      expect(sockets).toHaveLength(1)
      expect(result.current.run?.id).toBe('run-9')
      expect(result.current.run?.status).toBe('running')
      expect(api.setStatus).not.toHaveBeenCalled()
      unmount()
    }
  })

  it('joins an attach already waiting for the same run', async () => {
    const sockets = trackSockets()
    const reply = deferred<unknown>()
    api.getTestRunStatus.mockReturnValue(reply.promise)
    const { result } = renderHook(() => useLiveRun())

    let first: Promise<void> = Promise.resolve()
    let second: Promise<void> = Promise.resolve()
    act(() => {
      first = result.current.resume('app-1', 'v-1', 'run-9')
      second = result.current.resume('app-1', 'v-1', 'run-9')
    })
    await act(async () => { reply.resolve(progress()); await first; await second })

    expect(api.getTestRunStatus).toHaveBeenCalledTimes(1)
    expect(sockets).toHaveLength(1)
  })

  it('opens no socket for an attach the page left before the reply came', async () => {
    for (const leave of ['unmount', 'reset'] as const) {
      api.createWebSocketConnection.mockReset()
      const sockets = trackSockets()
      const reply = deferred<unknown>()
      api.getTestRunStatus.mockReset().mockReturnValue(reply.promise)
      const { result, unmount } = renderHook(() => useLiveRun())

      let p: Promise<void> = Promise.resolve()
      act(() => { p = result.current.resume('app-1', 'v-1', 'run-9') })
      if (leave === 'unmount') unmount()
      else act(() => { result.current.reset() })
      await act(async () => { reply.resolve(progress()); await p })

      expect(sockets).toHaveLength(0)
      if (leave === 'reset') { expect(result.current.run).toBeNull(); unmount() }
    }
  })

  it('opens no socket for a start the page left before the server answered', async () => {
    for (const leave of ['unmount', 'reset', 'resume'] as const) {
      api.createWebSocketConnection.mockReset()
      const sockets = trackSockets()
      const reply = deferred<{ runId: string }>()
      api.triggerRun.mockReset().mockReturnValue(reply.promise)
      api.getTestRunStatus.mockReset().mockResolvedValue(progress())
      const { result, unmount } = renderHook(() => useLiveRun())

      let p: Promise<string | null> = Promise.resolve(null)
      act(() => { p = result.current.start('tpl-1') })
      if (leave === 'unmount') unmount()
      else if (leave === 'reset') act(() => { result.current.reset() })
      else await act(async () => { await result.current.resume('app-1', 'v-1', 'run-9') })
      await act(async () => { reply.resolve({ runId: 'run-1' }); await p })

      expect(sockets.filter(s => s.runId === 'run-1')).toHaveLength(0)
      if (leave === 'resume') {
        expect(result.current.run?.id).toBe('run-9')
        expect(sockets).toHaveLength(1)
      }
      if (leave !== 'unmount') unmount()
    }
  })

  it('reconnects on its own when the connection drops, and saves nothing', async () => {
    vi.useFakeTimers()
    const sockets = trackSockets()
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })

    act(() => { sockets[0].error(); sockets[0].closed() })
    expect(result.current.run?.status).toBe('running')
    expect(api.setStatus).not.toHaveBeenCalled()
    expect(result.current.run?.logs.some(l => /Connection/.test(l.message))).toBe(false)

    api.getTestRunStatus.mockResolvedValue(progress({ progress: 60 }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })

    expect(api.getTestRunStatus).toHaveBeenCalledWith('run-1')
    expect(sockets).toHaveLength(2)
    expect(sockets[1].runId).toBe('run-1')
    expect(result.current.progressPct).toBe(60)
    expect(api.setStatus).not.toHaveBeenCalled()
  })

  it('waits longer after each failed reconnect', async () => {
    vi.useFakeTimers()
    const sockets = trackSockets()
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })
    api.getTestRunStatus.mockRejectedValueOnce(new Error('offline'))

    act(() => { sockets[0].closed() })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(api.getTestRunStatus).toHaveBeenCalledTimes(1)

    api.getTestRunStatus.mockResolvedValue(progress())
    await act(async () => { await vi.advanceTimersByTimeAsync(1999) })
    expect(api.getTestRunStatus).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(api.getTestRunStatus).toHaveBeenCalledTimes(2)
    expect(sockets).toHaveLength(2)
  })

  it('shows how the run ended if it finished while disconnected', async () => {
    vi.useFakeTimers()
    const sockets = trackSockets()
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })

    act(() => { sockets[0].closed() })
    api.getTestRunStatus.mockResolvedValue(progress({ status: 'completed' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })

    expect(result.current.run?.status).toBe('completed')
    expect(sockets).toHaveLength(1)
    expect(api.setStatus).not.toHaveBeenCalled()
  })

  it('stops reconnecting once the page resets', async () => {
    vi.useFakeTimers()
    const sockets = trackSockets()
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })

    act(() => { sockets[0].closed() })
    act(() => { result.current.reset() })
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })

    expect(api.getTestRunStatus).not.toHaveBeenCalled()
  })

  it('sends nothing when a run it attached to later finishes', async () => {
    const sockets = trackSockets()
    api.getTestRunStatus.mockResolvedValue(progress())
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.resume('app-1', 'v-1', 'run-9') })

    act(() => { sockets[0].progress(progress({ status: 'completed' })) })
    act(() => { sockets[0].closed() })

    expect(result.current.run?.status).toBe('completed')
    expect(api.setStatus).not.toHaveBeenCalled()
  })

  it('sends nothing when the socket of a finished run errors or closes', async () => {
    const sockets = trackSockets()
    api.getTestRunStatus.mockResolvedValue(progress())
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.resume('app-1', 'v-1', 'run-9') })
    act(() => { sockets[0].progress(progress({ status: 'failed' })) })

    act(() => { sockets[0].error(); sockets[0].closed() })

    expect(result.current.run?.status).toBe('failed')
    expect(api.setStatus).not.toHaveBeenCalled()
    expect(api.getTestRunStatus).toHaveBeenCalledTimes(1)
  })

  // The server saves a run's status only; the page sends just that, never
  // its guessed timing or any other field of the run.
  it('saves a stop as canceled, sending the status only', async () => {
    const sockets = trackSockets()
    api.getTestRunStatus.mockResolvedValue(progress())
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.resume('app-1', 'v-1', 'run-9') })

    await act(async () => { await result.current.stop() })
    act(() => { sockets[0].closed() })

    expect(api.setStatus).toHaveBeenCalledTimes(1)
    expect(api.setStatus).toHaveBeenCalledWith('run-9', 'cancelled')
    expect(api.getTestRunStatus).toHaveBeenCalledTimes(1)
  })
})

describe('useLiveRun and the test in progress', () => {
  const writing = { name: 'Sign in', position: 1, total: 2, activity: 'writing' }

  it('names the test the server says is in progress, in that step', async () => {
    const sockets = trackSockets()
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })

    act(() => { sockets[0].progress(progress({ phase: 'generating', currentTest: writing })) })

    expect(result.current.currentTest).toEqual(writing)
  })

  it('shows it right away after a reload, from the live status', async () => {
    api.getTestRunStatus.mockResolvedValue(progress({ phase: 'generating', currentTest: writing }))
    const { result } = renderHook(() => useLiveRun())

    await act(async () => { await result.current.resume('app-1', 'v-1', 'run-9') })

    expect(result.current.currentTest).toEqual(writing)
  })

  it('shows no test in a different step, or once the run ends', async () => {
    const sockets = trackSockets()
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })

    act(() => { sockets[0].progress(progress({ phase: 'processing', currentTest: writing })) })
    expect(result.current.currentTest).toBeNull()

    act(() => { sockets[0].progress(progress({ phase: 'generating', currentTest: writing })) })
    act(() => { sockets[0].progress(progress({ status: 'completed', phase: 'generating', currentTest: writing })) })
    expect(result.current.currentTest).toBeNull()
  })

  it('forgets the test on reset', async () => {
    const sockets = trackSockets()
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })
    act(() => { sockets[0].progress(progress({ phase: 'generating', currentTest: writing })) })

    act(() => { result.current.reset() })

    expect(result.current.currentTest).toBeNull()
  })
})

describe('useLiveRun and own copies', () => {
  it('keeps each copy of a test, with only the fields the server saves', async () => {
    const sockets = trackSockets()
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })

    // A live result's copies carry their own steps, the project's place and
    // a never-started flag, none of which the saved run keeps.
    const step = { id: 's1', name: 'Fill the form', status: 'failed' }
    act(() => {
      sockets[0].progress(progress({
        results: [{
          id: 'r1', runId: 'run-1', category: 'crud', name: 'Add a new employee', status: 'failed', steps: [], duration: 41000,
          copies: [
            { status: 'passed', duration: 41000, steps: [step] },
            { copy: 'tc-terminate', copyFor: 'Terminate an employee', order: 2, status: 'failed', duration: 9000, steps: [step], screenshot: 'x.png' },
            { copy: 'tc-close', copyFor: 'Close an account', order: 3, status: 'skipped', duration: 0, notStarted: true },
          ],
        }],
      }))
    })

    expect(result.current.run?.results[0].copies).toEqual([
      { status: 'passed', duration: 41000 },
      { copy: 'tc-terminate', copyFor: 'Terminate an employee', status: 'failed', duration: 9000 },
      { copy: 'tc-close', copyFor: 'Close an account', status: 'skipped', duration: 0 },
    ])
  })

  it('adds no copies to a test that had none', async () => {
    const sockets = trackSockets()
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })

    act(() => {
      sockets[0].progress(progress({
        results: [{ id: 'r1', runId: 'run-1', category: 'crud', name: 'Update a middle name', status: 'passed', steps: [], duration: 36000 }],
      }))
    })

    expect(result.current.run?.results[0]).not.toHaveProperty('copies')
  })
})

describe('describeCurrentTest', () => {
  it('words each step the way the card shows it', async () => {
    const { describeCurrentTest } = await import('../useLiveRun')
    const base = { name: 'Sign in', position: 2, total: 3 }
    expect(describeCurrentTest({ ...base, activity: 'writing' })).toBe('writing "Sign in" (2 of 3)')
    expect(describeCurrentTest({ ...base, activity: 'running' })).toBe('running "Sign in" (2 of 3)')
    expect(describeCurrentTest({ ...base, activity: 'fixing' })).toBe('fixing "Sign in" (2 of 3)')
    expect(describeCurrentTest({ ...base, activity: 'checking' })).toBe('checking the fix to "Sign in" (2 of 3)')
  })
})

describe("useLiveRun — a line's stage and result words", () => {
  const words = { stage: 'run', result: 'failed', test: 'Filter loans by date', stepNumber: 2, stepWords: 'Open the loans page' }
  const line = { timestamp: '2026-12-08T10:00:00Z', level: 'warn', message: 'run · failed · test: Filter loans by date', agent: 'executor', words }

  it('keeps them on a live update', async () => {
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.start('tpl-1') })
    const onProgress = api.createWebSocketConnection.mock.calls[0][1] as (p: unknown) => void
    act(() => { onProgress(progress({ logs: [line] })) })
    expect(result.current.run?.logs[0]?.words).toEqual(words)
  })

  it('keeps them when it reattaches to a run in flight', async () => {
    api.getActiveRuns.mockResolvedValue(['run-9'])
    api.getTestRunStatus.mockResolvedValue(progress({ status: 'running', logs: [line] }))
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.resume('app-1', 'v-1') })
    expect(result.current.run?.logs[0]?.words).toEqual(words)
  })
})

describe('useLiveRun — only new log lines arrive live', () => {
  const line = (n: number) => ({ timestamp: '2026-12-11T10:00:00.000Z', level: 'info', message: `line ${n}` })
  const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => line(from + i))
  const messages = (run: { logs: Array<{ message: string }> } | null) => run?.logs.map(l => l.message) ?? []

  it('adds new lines at their number, replaces an overlap, and takes a first full message after the run was loaded', async () => {
    api.getActiveRuns.mockResolvedValue(['run-9'])
    api.getTestRunStatus.mockResolvedValue(progress({ logs: lines(0, 3) }))
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.resume('app-1', 'v-1') })
    expect(messages(result.current.run)).toEqual(['line 0', 'line 1', 'line 2'])

    const onProgress = api.createWebSocketConnection.mock.calls[0][1] as (p: unknown) => void
    // A new socket's first message has every line: the same three, plus one.
    act(() => { onProgress(progress({ logs: lines(0, 4), logsFrom: 0 })) })
    expect(messages(result.current.run)).toEqual(['line 0', 'line 1', 'line 2', 'line 3'])
    // Then only new lines.
    act(() => { onProgress(progress({ logs: lines(4, 6), logsFrom: 4 })) })
    // An overlap replaces, never repeats.
    act(() => { onProgress(progress({ logs: lines(5, 7), logsFrom: 5 })) })
    expect(messages(result.current.run)).toEqual(['line 0', 'line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6'])
    // A message with no logsFrom is the whole log.
    act(() => { onProgress(progress({ logs: lines(0, 8) })) })
    expect(messages(result.current.run)).toHaveLength(8)
  })

  /** Resume a run with lines 0–2, then lose lines 3–4 to a gap; the
   * reread finds the run finished and out of the server's memory. */
  async function finishWhileDisconnected(savedLines: () => Promise<unknown>) {
    api.getActiveRuns.mockResolvedValue(['run-9'])
    api.getTestRunStatus.mockResolvedValue(progress({ logs: lines(0, 3) }))
    const { result } = renderHook(() => useLiveRun())
    await act(async () => { await result.current.resume('app-1', 'v-1') })
    const onProgress = api.createWebSocketConnection.mock.calls[0][1] as (p: unknown) => void
    api.getTestRunStatus.mockResolvedValue(progress({ status: 'completed', logs: [] }))
    api.allRunLogs.mockImplementation(savedLines)
    act(() => { onProgress(progress({ logs: lines(5, 6), logsFrom: 5 })) })
    await act(async () => { await vi.runOnlyPendingTimersAsync() })
    return result
  }

  it('reads the saved log of a run that finished while it was disconnected, so the missing lines arrive', async () => {
    vi.useFakeTimers()
    try {
      const result = await finishWhileDisconnected(async () => lines(0, 7))
      expect(api.allRunLogs).toHaveBeenCalledWith('run-9')
      // Lines 3 to 6 were missed while disconnected; the saved log brings them.
      expect(messages(result.current.run)).toEqual(lines(0, 7).map(l => l.message))
      expect(result.current.run?.status).toBe('completed')
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps its lines when the saved log can't be read", async () => {
    vi.useFakeTimers()
    try {
      const result = await finishWhileDisconnected(async () => { throw new Error('offline') })
      expect(messages(result.current.run)).toEqual(['line 0', 'line 1', 'line 2'])
      expect(result.current.run?.status).toBe('completed')
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops the socket and reads the run whole again when lines were missed', async () => {
    vi.useFakeTimers()
    try {
      api.getActiveRuns.mockResolvedValue(['run-9'])
      api.getTestRunStatus.mockResolvedValue(progress({ logs: lines(0, 2) }))
      const { result } = renderHook(() => useLiveRun())
      await act(async () => { await result.current.resume('app-1', 'v-1') })
      const first = api.createWebSocketConnection.mock.results[0]!.value as { close: ReturnType<typeof vi.fn> }
      const onProgress = api.createWebSocketConnection.mock.calls[0][1] as (p: unknown) => void

      // Starts at line 5, but the page has 2: lines 2 to 4 were missed.
      api.getTestRunStatus.mockResolvedValue(progress({ logs: lines(0, 6) }))
      act(() => { onProgress(progress({ logs: lines(5, 6), logsFrom: 5 })) })
      expect(first.close).toHaveBeenCalled()
      expect(messages(result.current.run)).toEqual(['line 0', 'line 1'])

      // The reconnect reads the run whole, then opens a new socket.
      await act(async () => { await vi.runOnlyPendingTimersAsync() })
      expect(messages(result.current.run)).toEqual(lines(0, 6).map(l => l.message))
      expect(api.createWebSocketConnection).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
