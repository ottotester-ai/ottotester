/**
 * The Proposed tab's scripted status, and the run it follows.
 *
 * The regression this exists to stop is not a wrong value. It is the
 * value never being asked for: `CandidatesSection` takes the status as an
 * optional prop, `Applications.tsx` used to supply it, and the move
 * to the Tests area brought the component without the fetch. Nothing
 * failed to compile and nothing errored — the whole feature simply went
 * quiet for a year of commits, and the component's own tests could not
 * see it because they pass the prop in directly.
 *
 * So the first test here is the unglamorous one: that a fetch happens at
 * all.
 */
import { renderHook, act, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setActiveWorkspaceId } from '@/lib/workspace'

/** Stubbed at the transport, not by mocking `@/lib/api`.
 *
 * Mocking that module — even spreading the real one back in — perturbs
 * the module registry enough that a debounce timer another suite leaves
 * running throws when it fires, surfacing as an unhandled error in a file
 * unrelated to this one. Confirmed by running the suite with and without
 * this file. Stubbing `fetch` keeps the real API layer under test, which
 * is the more honest thing to exercise anyway: it means the URL and the
 * response handling are covered too. */
const api = {
  status: vi.fn<() => Promise<unknown>>(),
  run: vi.fn<() => Promise<unknown>>(),
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

let realFetch: typeof fetch

/** Every URL `fetch` was called with this test. */
function fetchedUrls(): string[] {
  return (globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls
    .map(c => String(c[0]))
}

const { useProposedScriptedStatus } = await import('../useProposedScriptedStatus')

const status = (byCandidate: Record<string, string> = {}) => ({
  variantId: 'v-1',
  byCandidate,
  linksByCandidate: {},
  summary: { total: 1, proposed: 1, planned: 0, scripted: 0, ready: 0 },
})

beforeEach(() => {
  // Every workspace-scoped URL is built from this and it throws when
  // unset, so without it the reads fail before reaching the stub.
  setActiveWorkspaceId('ws-1')
  api.status.mockReset().mockResolvedValue(status())
  api.run.mockReset().mockResolvedValue({ _id: 'run-1', status: 'running' })
  realFetch = globalThis.fetch
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('scripted-status')) return json(await api.status())
    if (url.includes('/test-runs/')) return json(await api.run())
    return json({})
  }) as unknown as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  vi.useRealTimers()
})

describe('reading the status', () => {
  it('asks for it, for the selected app and variant', async () => {
    renderHook(() => useProposedScriptedStatus('app-1', 'v-1'))
    await waitFor(() => expect(fetchedUrls().some(u => u.includes('/applications/app-1/') && u.includes('variantId=v-1'))).toBe(true))
  })

  it('returns what it read', async () => {
    api.status.mockResolvedValue(status({ c1: 'planned' }))
    const { result } = renderHook(() => useProposedScriptedStatus('app-1', 'v-1'))
    await waitFor(() => expect(result.current.scriptedStatus?.byCandidate.c1).toBe('planned'))
  })

  it('re-reads when the variant changes', async () => {
    const { rerender } = renderHook(
      ({ v }: { v: string }) => useProposedScriptedStatus('app-1', v),
      { initialProps: { v: 'v-1' } },
    )
    await waitFor(() => expect(fetchedUrls().some(u => u.includes('/applications/app-1/') && u.includes('variantId=v-1'))).toBe(true))
    rerender({ v: 'v-2' })
    await waitFor(() => expect(fetchedUrls().some(u => u.includes('variantId=v-2'))).toBe(true))
  })

  it('leaves the status unknown when the read fails', async () => {
    // Unknown blocks the action downstream. Holding a stale snapshot
    // would instead answer confidently with something we no longer know
    // to be true.
    api.status.mockRejectedValue(new Error('nope'))
    const { result } = renderHook(() => useProposedScriptedStatus('app-1', 'v-1'))
    await waitFor(() => expect(api.status).toHaveBeenCalled())
    expect(result.current.scriptedStatus).toBeUndefined()
  })

  it('asks for nothing until an app and a variant are chosen', () => {
    renderHook(() => useProposedScriptedStatus(null, null))
    expect(api.status).not.toHaveBeenCalled()
  })
})

describe('telling the page to re-read coverage', () => {
  // The Proposed tab's coverage bar comes from a separate read, so every
  // re-read of the status has to say so, or the bar lags the badges.
  it('says so on an explicit refresh, but not on the first read', async () => {
    const onReread = vi.fn()
    const { result } = renderHook(() => useProposedScriptedStatus('app-1', 'v-1', { onReread }))
    await waitFor(() => expect(api.status).toHaveBeenCalledTimes(1))
    expect(onReread).not.toHaveBeenCalled()
    act(() => { result.current.refresh() })
    expect(onReread).toHaveBeenCalledTimes(1)
  })

  it('says so on each poll while a run is writing', async () => {
    vi.useFakeTimers()
    const onReread = vi.fn()
    const { result } = renderHook(() => useProposedScriptedStatus('app-1', 'v-1', { onReread }))
    act(() => { result.current.onRunStarted('run-1', ['c1']) })
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(onReread).toHaveBeenCalledTimes(1)
  })
})

describe('following the run it started', () => {
  it('reports which suggestions are being written', async () => {
    const { result } = renderHook(() => useProposedScriptedStatus('app-1', 'v-1'))
    act(() => { result.current.onRunStarted('run-1', ['c1', 'c2']) })
    await waitFor(() => expect([...result.current.writingCandidateIds]).toEqual(['c1', 'c2']))
  })

  it('releases them once every one has a test', async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useProposedScriptedStatus('app-1', 'v-1'))
    act(() => { result.current.onRunStarted('run-1', ['c1']) })

    api.status.mockResolvedValue(status({ c1: 'planned' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })

    expect(result.current.writingCandidateIds.size).toBe(0)
  })

  it('releases them when the run ends without writing them', async () => {
    // A failed or canceled run must not leave rows blocked forever —
    // trying again is the only way forward and it has to be possible.
    vi.useFakeTimers()
    api.run.mockResolvedValue({ _id: 'run-1', status: 'failed' })
    const { result } = renderHook(() => useProposedScriptedStatus('app-1', 'v-1'))
    act(() => { result.current.onRunStarted('run-1', ['c1']) })

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })

    expect(result.current.writingCandidateIds.size).toBe(0)
  })

  it('keeps them blocked while the run is still going', async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useProposedScriptedStatus('app-1', 'v-1'))
    act(() => { result.current.onRunStarted('run-1', ['c1']) })

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })

    expect(result.current.writingCandidateIds.has('c1')).toBe(true)
  })

  it('gives up rather than polling for as long as the tab is open', async () => {
    // A run that never reports a terminal state would otherwise be
    // followed forever.
    vi.useFakeTimers()
    api.run.mockRejectedValue(new Error('gone'))
    const { result } = renderHook(() => useProposedScriptedStatus('app-1', 'v-1'))
    act(() => { result.current.onRunStarted('run-1', ['c1']) })

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000 * 61) })

    expect(result.current.writingCandidateIds.size).toBe(0)
  })

  it('keeps following a run after its rows unblock, and says once when it ends', async () => {
    vi.useFakeTimers()
    const onRunFinished = vi.fn()
    const { result } = renderHook(() => useProposedScriptedStatus('app-1', 'v-1', { onRunFinished }))
    act(() => { result.current.onRunStarted('run-1', ['c1']) })

    // The test case appears while the writer is still at work: rows unblock.
    api.status.mockResolvedValue(status({ c1: 'planned' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(result.current.writingCandidateIds.size).toBe(0)
    expect(onRunFinished).not.toHaveBeenCalled()

    // The run ends, perhaps having sent the test back with a reason.
    api.run.mockResolvedValue({ _id: 'run-1', status: 'completed' })
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(onRunFinished).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(onRunFinished).toHaveBeenCalledTimes(1)
  })

  it('stops blocking rows after a variant change', async () => {
    // The run belongs to the variant it started in. Rows in a different
    // variant have nothing to do with it.
    const { result, rerender } = renderHook(
      ({ v }: { v: string }) => useProposedScriptedStatus('app-1', v),
      { initialProps: { v: 'v-1' } },
    )
    act(() => { result.current.onRunStarted('run-1', ['c1']) })
    await waitFor(() => expect(result.current.writingCandidateIds.size).toBe(1))

    rerender({ v: 'v-2' })

    await waitFor(() => expect(result.current.writingCandidateIds.size).toBe(0))
  })
})

/**
 * Two runs at once, and releasing on a status we could not re-read
 * (both found in review).
 *
 * An operator can start a run, then tick more suggestions and start
 * another while the first is still writing. Tracking one run released
 * the first run's suggestions the moment the second began. And releasing
 * a finished run while holding a stale status re-enabled rows that
 * status still called unbuilt. Both reopen the exact window this closes.
 */
describe('when more than one run is in flight', () => {
  it('keeps the first run\'s suggestions blocked when a second starts', async () => {
    const { result } = renderHook(() => useProposedScriptedStatus('app-1', 'v-1'))
    act(() => { result.current.onRunStarted('run-1', ['c1']) })
    act(() => { result.current.onRunStarted('run-2', ['c2']) })

    await waitFor(() => {
      expect(result.current.writingCandidateIds.has('c1')).toBe(true)
      expect(result.current.writingCandidateIds.has('c2')).toBe(true)
    })
  })

  it('releases each run on its own', async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useProposedScriptedStatus('app-1', 'v-1'))
    act(() => { result.current.onRunStarted('run-1', ['c1']) })
    act(() => { result.current.onRunStarted('run-2', ['c2']) })

    // run-1's suggestion is written; run-2's is not, and run-2 is running.
    api.status.mockResolvedValue(status({ c1: 'planned' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })

    expect(result.current.writingCandidateIds.has('c1')).toBe(false)
    expect(result.current.writingCandidateIds.has('c2')).toBe(true)
  })
})

describe('releasing a run when the status could not be re-read', () => {
  it('says the status is unknown rather than trusting the stale one', async () => {
    // Otherwise the rows come back selectable against a snapshot that
    // still calls them unbuilt, which is a duplicate waiting to happen.
    vi.useFakeTimers()
    const { result } = renderHook(() => useProposedScriptedStatus('app-1', 'v-1'))
    await act(async () => {})
    act(() => { result.current.onRunStarted('run-1', ['c1']) })

    api.status.mockRejectedValue(new Error('down'))
    api.run.mockResolvedValue({ _id: 'run-1', status: 'completed' })
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })

    expect(result.current.writingCandidateIds.size).toBe(0)
    expect(result.current.scriptedStatus).toBeUndefined()
  })

  it('keeps the fresh status when the read did succeed', async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useProposedScriptedStatus('app-1', 'v-1'))
    act(() => { result.current.onRunStarted('run-1', ['c1']) })

    api.status.mockResolvedValue(status({ c1: 'proposed' }))
    api.run.mockResolvedValue({ _id: 'run-1', status: 'failed' })
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })

    expect(result.current.writingCandidateIds.size).toBe(0)
    expect(result.current.scriptedStatus).toBeDefined()
  })
})

/**
 * The wiring itself.
 *
 * Every other test here proves the hook works. None of them would notice
 * the page not calling it, which is precisely the failure that shipped:
 * The move to the Tests area moved the section and left the fetch behind, the prop is
 * optional, and TypeScript reports nothing. Verified by hand while
 * fixing this — removing the prop from the page produces zero type
 * errors.
 *
 * So this reads the page and asserts the wiring is present. A source
 * assertion is a blunt instrument and normally the wrong tool; it earns
 * its place here because the thing being protected is an ABSENCE, and an
 * absence is invisible to both the compiler and to any test that renders
 * the component with the prop supplied.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

describe('the Tests page actually uses this', () => {
  const page = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '..', 'index.tsx'),
    'utf8',
  )

  it('calls the hook', () => {
    expect(page).toMatch(/useProposedScriptedStatus\(/)
  })

  it('passes the status down to the suggestions list', () => {
    expect(page).toMatch(/scriptedStatus=\{/)
  })

  it('passes the in-flight run down too', () => {
    // Without these two the duplicate window stays open even though the
    // status is being fetched correctly.
    expect(page).toMatch(/writingCandidateIds=\{/)
    expect(page).toMatch(/onRunStarted=\{/)
  })
})
