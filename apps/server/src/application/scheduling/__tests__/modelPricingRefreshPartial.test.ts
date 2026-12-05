/**
 * A refresh pass that failed to write some price rows is `partial`, not `ok`.
 *
 * The boot catch-up stops retrying a price list once it has an `ok` run. A
 * pass that applied most rows but failed some would otherwise end the retries
 * with those models still unpriced, which the server refuses to run.
 */
import { describe, expect, it, vi } from 'vitest'

const outcome = vi.hoisted(() => ({ value: null as unknown }))
vi.mock('@server/infrastructure/bi/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/bi/index.js')>()),
  refreshCatalogSource: vi.fn(async () => outcome.value),
}))
vi.mock('@server/application/modelVerification/availability.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/application/modelVerification/availability.js')>()),
  loadAvailability: vi.fn(async () => undefined),
}))

const { runModelPricingRefresh } = await import('../modelPricingRefresh.js')

const applied = (failed: number) => ({
  status: 'applied',
  inserted: 5,
  updated: 2,
  preserved: 0,
  failed,
  pending: 0,
  swings: [],
})

describe('runModelPricingRefresh', () => {
  it('is ok when every row was written', async () => {
    outcome.value = applied(0)
    expect(await runModelPricingRefresh(() => {}, 'litellm')).toEqual({ status: 'ok' })
  })

  it('is partial, with the count, when some rows failed to write', async () => {
    outcome.value = applied(2)
    const logs: string[] = []
    expect(await runModelPricingRefresh((_level, m) => logs.push(m), 'litellm')).toEqual({
      status: 'partial',
      reason: '2 price row(s) could not be written',
    })
    expect(logs.some((m) => m.includes('partly applied'))).toBe(true)
  })
})
