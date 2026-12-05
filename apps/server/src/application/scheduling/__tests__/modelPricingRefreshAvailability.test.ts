/**
 * A price refresh re-reads which models can be used.
 *
 * A model with no price is not offered, so a refresh that gives one its
 * first price must make it available without a restart. The rate card
 * (`litellm`) is a price-only source with no listing of its own, so this is
 * pinned on it specifically.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => ({
  loadAvailability: vi.fn(async () => {}),
  refreshCatalogSource: vi.fn(),
}))

vi.mock('@server/application/modelVerification/availability.js', async (orig) => ({
  ...(await orig<object>()),
  loadAvailability: mocks.loadAvailability,
}))
vi.mock('@server/infrastructure/bi/index.js', async (orig) => ({
  ...(await orig<object>()),
  refreshCatalogSource: mocks.refreshCatalogSource,
}))

const { runModelPricingRefresh } = await import('@server/application/scheduling/modelPricingRefresh.js')

beforeEach(() => {
  mocks.loadAvailability.mockClear()
  mocks.refreshCatalogSource.mockReset()
})

describe('a price refresh re-reads availability', () => {
  it('after a rate-card pass, which lists no models of its own', async () => {
    mocks.refreshCatalogSource.mockResolvedValue({ status: 'applied' })
    await runModelPricingRefresh(() => {}, 'litellm')
    expect(mocks.loadAvailability).toHaveBeenCalledTimes(1)
  })

  it('after a pass that failed, so a half-applied pass is not left stale', async () => {
    mocks.refreshCatalogSource.mockResolvedValue({ status: 'failed', reason: 'down' })
    await runModelPricingRefresh(() => {}, 'litellm')
    expect(mocks.loadAvailability).toHaveBeenCalledTimes(1)
  })
})
