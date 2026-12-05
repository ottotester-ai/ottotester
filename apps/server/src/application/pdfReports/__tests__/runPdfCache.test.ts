/**
 * Tests for the per-run PDF render cache.
 *
 * The cache is a simple in-process Map with TTL + a soft eviction
 * cap. Tests pin:
 *   - happy path: first call renders + stores; second call returns
 *     the cached buffer without calling render again
 *   - different (runId, kind) keys don't collide — summary and
 *     detailed for the same run cache independently
 *   - eviction kicks in at the MAX_ENTRIES cap (oldest out)
 *   - test helpers clear state between tests
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getOrRender,
  _clearCacheForTests,
  _sizeForTests,
} from '../runPdfCache.js'

beforeEach(() => {
  _clearCacheForTests()
})
afterEach(() => {
  _clearCacheForTests()
})

describe('runPdfCache.getOrRender', () => {
  it('renders + stores on first call, returns cached buffer on second', async () => {
    const render = vi.fn().mockResolvedValue(Buffer.from('FAKE-PDF'))

    const first = await getOrRender('run-1', 'summary', render)
    const second = await getOrRender('run-1', 'summary', render)

    expect(first.toString()).toBe('FAKE-PDF')
    expect(second.toString()).toBe('FAKE-PDF')
    // The render function fired exactly once — second call was a hit.
    expect(render).toHaveBeenCalledTimes(1)
    expect(_sizeForTests()).toBe(1)
  })

  it('keys cache entries by (runId, kind) — same run with different kinds cache separately', async () => {
    const renderSummary = vi.fn().mockResolvedValue(Buffer.from('SUMMARY'))
    const renderDetailed = vi.fn().mockResolvedValue(Buffer.from('DETAILED'))

    const sum = await getOrRender('run-1', 'summary', renderSummary)
    const det = await getOrRender('run-1', 'detailed', renderDetailed)
    // Second pull of each — both should hit.
    const sum2 = await getOrRender('run-1', 'summary', renderSummary)
    const det2 = await getOrRender('run-1', 'detailed', renderDetailed)

    expect(sum.toString()).toBe('SUMMARY')
    expect(det.toString()).toBe('DETAILED')
    expect(sum2.toString()).toBe('SUMMARY')
    expect(det2.toString()).toBe('DETAILED')
    expect(renderSummary).toHaveBeenCalledTimes(1)
    expect(renderDetailed).toHaveBeenCalledTimes(1)
    expect(_sizeForTests()).toBe(2) // both entries coexist
  })

  it('evicts the oldest entry when MAX_ENTRIES (50) would be exceeded', async () => {
    // Fill the cache to capacity + 1; the 51st insert evicts the
    // first. The cache module documents the cap as 50; this test
    // pins that value indirectly by inserting one more than it.
    for (let i = 0; i < 50; i++) {
      await getOrRender(`run-${i}`, 'summary', async () =>
        Buffer.from(`PDF-${i}`),
      )
    }
    expect(_sizeForTests()).toBe(50)

    // Insert the 51st — should evict `run-0:summary`.
    await getOrRender('run-50', 'summary', async () => Buffer.from('PDF-50'))

    expect(_sizeForTests()).toBe(50) // still at cap

    // `run-0` should now be a miss again (re-rendering counts as
    // proof of eviction).
    const reRender = vi.fn().mockResolvedValue(Buffer.from('PDF-0-RE'))
    await getOrRender('run-0', 'summary', reRender)
    expect(reRender).toHaveBeenCalledTimes(1)
  })
})
