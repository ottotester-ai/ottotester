/**
 * Tests for the stale-chunk auto-recovery.
 *
 * `installPreloadErrorRecovery` takes injectable `reload` / `now` so the
 * cooldown policy can be exercised without touching `window.location` or
 * real wall-clock time. The reporter defaults to no-op under vitest
 * (VITE_ERROR_REPORTER_ENABLED unset), so the `flush().finally(reload)`
 * chain resolves on a microtask — tests await a macrotask tick before
 * asserting the reload fired.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import {
  installPreloadErrorRecovery,
  shouldAutoReload,
} from '@/lib/preloadRecovery'
import { getErrorReporter } from '@/lib/errorReporter'

const STORAGE_KEY = 'ottotester.preloadReloadAt'

/** Let the flush().finally(reload) microtask chain settle. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Dispatch a vite:preloadError; returns the event so callers can read
 * `defaultPrevented`. */
function firePreloadError(failedUrl?: string): Event {
  // Vite dispatches this event as `cancelable: true` so handlers can
  // preventDefault() to suppress the rethrow — mirror that here, else
  // preventDefault() is a silent no-op and defaultPrevented stays false.
  const event = new Event('vite:preloadError', { cancelable: true })
  if (failedUrl) {
    ;(event as Event & { payload?: unknown }).payload = new Error(failedUrl)
  }
  window.dispatchEvent(event)
  return event
}

describe('shouldAutoReload', () => {
  it('allows a reload once the cooldown has fully elapsed', () => {
    expect(shouldAutoReload(10_000, 0, 10_000)).toBe(true)
  })

  it('allows a reload well past the cooldown', () => {
    expect(shouldAutoReload(50_000, 30_000, 10_000)).toBe(true)
  })

  it('blocks a reload inside the cooldown window', () => {
    expect(shouldAutoReload(9_999, 0, 10_000)).toBe(false)
    expect(shouldAutoReload(50_000, 45_000, 10_000)).toBe(false)
  })

  it('treats the exact boundary as elapsed (>=)', () => {
    expect(shouldAutoReload(10_000, 1, 10_000)).toBe(false)
    expect(shouldAutoReload(10_001, 1, 10_000)).toBe(true)
  })
})

describe('installPreloadErrorRecovery', () => {
  let reload: Mock<() => void>
  let dispose: (() => void) | null

  beforeEach(() => {
    sessionStorage.clear()
    reload = vi.fn<() => void>()
    dispose = null
    // No-op reporter logs via console.warn — keep test output clean.
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    dispose?.()
    vi.restoreAllMocks()
  })

  it('reloads once and prevents default on the first preload error', async () => {
    dispose = installPreloadErrorRecovery({ reload, now: () => 50_000, cooldownMs: 10_000 })

    const event = firePreloadError()
    expect(event.defaultPrevented).toBe(true)

    await tick()
    expect(reload).toHaveBeenCalledTimes(1)
    // Guard timestamp persisted for the next occurrence.
    expect(sessionStorage.getItem(STORAGE_KEY)).toBe('50000')
  })

  it('does not reload (or preventDefault) on a second error inside the cooldown', async () => {
    sessionStorage.setItem(STORAGE_KEY, '45000') // reloaded 5s ago
    dispose = installPreloadErrorRecovery({ reload, now: () => 50_000, cooldownMs: 10_000 })

    const event = firePreloadError()
    expect(event.defaultPrevented).toBe(false) // Vite's default throw proceeds → real error shows

    await tick()
    expect(reload).not.toHaveBeenCalled()
  })

  it('reloads again once the cooldown has elapsed (later redeploy)', async () => {
    sessionStorage.setItem(STORAGE_KEY, '30000') // reloaded 20s ago
    dispose = installPreloadErrorRecovery({ reload, now: () => 50_000, cooldownMs: 10_000 })

    const event = firePreloadError()
    expect(event.defaultPrevented).toBe(true)

    await tick()
    expect(reload).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem(STORAGE_KEY)).toBe('50000')
  })

  it('records one recovery message with the failed asset URL', async () => {
    const capture = vi.spyOn(getErrorReporter(), 'captureMessage')
    dispose = installPreloadErrorRecovery({ reload, now: () => 50_000, cooldownMs: 10_000 })

    firePreloadError('Failed to fetch dynamically imported module: /assets/Analytics-x.js')
    await tick()

    expect(capture).toHaveBeenCalledTimes(1)
    const [message, level, context] = capture.mock.calls[0]
    expect(message).toMatch(/stale deployment assets/i)
    expect(level).toBe('warn')
    expect(context?.tags?.source).toBe('preloadRecovery')
    expect(context?.extra?.failedUrl).toContain('Analytics-x.js')
  })

  it('recovers when the stored timestamp is corrupted (NaN treated as no prior reload)', async () => {
    sessionStorage.setItem(STORAGE_KEY, 'not-a-number')
    dispose = installPreloadErrorRecovery({ reload, now: () => 50_000, cooldownMs: 10_000 })

    const event = firePreloadError()
    expect(event.defaultPrevented).toBe(true)

    await tick()
    expect(reload).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem(STORAGE_KEY)).toBe('50000')
  })

  it('does not reload when sessionStorage is unavailable (cannot guarantee no loop)', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked')
    })
    dispose = installPreloadErrorRecovery({ reload, now: () => 50_000, cooldownMs: 10_000 })

    const event = firePreloadError()
    expect(event.defaultPrevented).toBe(false)

    await tick()
    expect(reload).not.toHaveBeenCalled()
  })
})
