/**
 * `useReferenceDocExtractionPolling`.
 *
 * The loop that advances a document's status while it is still being
 * read. It lived inline in a page for ten days after the UI it served
 * moved elsewhere, and nothing failed the whole time, because a page
 * that simply does not poll looks exactly like a page with nothing to
 * poll for. So the rules get pinned here directly.
 *
 * Two of these are the ones a careless implementation gets wrong while
 * still looking right:
 *
 *   - Depending on the callback's identity restarts the interval every
 *     render, polling far harder than intended.
 *   - Ignoring the callback's identity leaves the timer holding a stale
 *     closure, refreshing the app the user has just navigated away from.
 *
 * A test that only counts intervals catches neither, so the last two
 * cases check the tick's timing AND which callback it reached.
 */
import { render, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ReferenceDocExtractionStatus } from '@/types'
import { useReferenceDocExtractionPolling } from '@/hooks/useReferenceDocExtractionPolling'

type Doc = { extractionStatus?: ReferenceDocExtractionStatus }

function Probe({ docs, refresh }: { docs?: Doc[]; refresh: () => void }) {
  useReferenceDocExtractionPolling(docs, refresh)
  return null
}

/** One poll period, plus a margin, inside `act` so React flushes. */
async function tick(times = 1): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => { vi.advanceTimersByTime(3000) })
  }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('when it asks', () => {
  it('keeps asking while a document is still being read', async () => {
    const refresh = vi.fn()
    render(<Probe docs={[{ extractionStatus: 'extracting' }]} refresh={refresh} />)

    // Nothing on mount: the caller already has whatever the page loaded.
    expect(refresh).not.toHaveBeenCalled()

    await tick(3)
    expect(refresh).toHaveBeenCalledTimes(3)
  })

  it('asks for a queued document too, not just one being read', async () => {
    // `pending` is where a document sits while the queue is busy, which on
    // a loaded server is most of its life. Missing it would leave the row
    // stuck on "Queued" forever, which is the reported symptom.
    const refresh = vi.fn()
    render(<Probe docs={[{ extractionStatus: 'pending' }]} refresh={refresh} />)
    await tick()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('keeps asking while a document waits to retry', async () => {
    // A retrying document finishes or fails on its own a few minutes
    // later; without asking, the row would stay on "Retrying".
    const refresh = vi.fn()
    render(<Probe docs={[{ extractionStatus: 'retrying' }]} refresh={refresh} />)
    await tick()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('asks while any one document is still working', async () => {
    const refresh = vi.fn()
    render(
      <Probe
        docs={[{ extractionStatus: 'done' }, { extractionStatus: 'failed' }, { extractionStatus: 'pending' }]}
        refresh={refresh}
      />,
    )
    await tick()
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('when it stops', () => {
  it.each<[string, Doc[] | undefined]>([
    ['every document has settled', [{ extractionStatus: 'done' }, { extractionStatus: 'failed' }]],
    ['there are no documents', []],
    ['the list is missing entirely', undefined],
    ['a document predates the status field', [{}]],
  ])('never asks when %s', async (_label, docs) => {
    const refresh = vi.fn()
    render(<Probe docs={docs} refresh={refresh} />)
    await tick(3)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('stops once the last document settles', async () => {
    const refresh = vi.fn()
    const { rerender } = render(
      <Probe docs={[{ extractionStatus: 'extracting' }]} refresh={refresh} />,
    )
    await tick()
    expect(refresh).toHaveBeenCalledTimes(1)

    rerender(<Probe docs={[{ extractionStatus: 'done' }]} refresh={refresh} />)
    await tick(3)
    // Still one. Polling a settled document forever is the other half of
    // getting this wrong.
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('stops when the caller unmounts', async () => {
    const refresh = vi.fn()
    const { unmount } = render(
      <Probe docs={[{ extractionStatus: 'extracting' }]} refresh={refresh} />,
    )
    await tick()
    unmount()
    await tick(3)
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('which callback it reaches', () => {
  it('does not restart the timer when the callback identity changes', async () => {
    // The caller passes an inline arrow, so this happens on every render.
    // A timer that depends on it is rebuilt each time, and its period
    // restarts from zero: advancing a full period would produce no tick
    // at all if the rerenders keep landing.
    const refresh = vi.fn()
    const docs: Doc[] = [{ extractionStatus: 'extracting' }]
    const { rerender } = render(<Probe docs={docs} refresh={() => refresh()} />)

    for (let i = 0; i < 3; i++) {
      await act(async () => { vi.advanceTimersByTime(2000) })
      rerender(<Probe docs={docs} refresh={() => refresh()} />)
    }
    await act(async () => { vi.advanceTimersByTime(1000) })

    // 6000ms of elapsed time across the rerenders, so two full periods.
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('calls the newest callback, not the one it started with', async () => {
    // The stale-closure half. `refreshApp` is memoized on the selected app
    // id, so switching apps gives a new callback; a timer holding the old
    // one refreshes the app the user just left, and every count-based
    // assertion still passes.
    const first = vi.fn()
    const second = vi.fn()
    const docs: Doc[] = [{ extractionStatus: 'extracting' }]

    const { rerender } = render(<Probe docs={docs} refresh={first} />)
    rerender(<Probe docs={docs} refresh={second} />)
    await tick()

    expect(second).toHaveBeenCalledTimes(1)
    expect(first).not.toHaveBeenCalled()
  })

  it('keeps ticking when a new array of the same statuses arrives mid-period', async () => {
    // Every refresh replaces the app object, so `docs` is a new array each
    // render even when nothing about it changed, and a page rerenders for
    // plenty of reasons besides this loop. Watching the array itself would
    // restart the period on each of those, and a page rerendering faster
    // than the period would never tick at all.
    //
    // The rerenders land BEFORE each period completes on purpose. Ticking
    // first and rerendering after would pass either way, which is what an
    // earlier version of this test did.
    const refresh = vi.fn()
    const { rerender } = render(
      <Probe docs={[{ extractionStatus: 'extracting' }]} refresh={refresh} />,
    )

    for (let i = 0; i < 3; i++) {
      await act(async () => { vi.advanceTimersByTime(2000) })
      rerender(<Probe docs={[{ extractionStatus: 'extracting' }]} refresh={refresh} />)
    }
    await act(async () => { vi.advanceTimersByTime(1000) })

    // 6000ms elapsed, so two full periods.
    expect(refresh).toHaveBeenCalledTimes(2)
  })
})
