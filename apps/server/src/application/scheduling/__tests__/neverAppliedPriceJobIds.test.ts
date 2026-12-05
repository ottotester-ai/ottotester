/**
 * Which price jobs run at boot (`neverAppliedPriceJobIds`).
 *
 * The rate card, where direct-key models get their prices, runs at boot until
 * one pass has applied prices: an active job, on an install it applies to,
 * with no run that succeeded with outcome `ok`. A paused job stays paused,
 * and an install with no direct-key supplier never runs it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const rows = new Map<string, { status: string }>()
const applied = new Set<string>()
vi.mock('@server/domain/scheduledJobs/index.js', () => ({
  findByJobId: vi.fn(async (jobId: string) => rows.get(jobId) ?? null),
  hasRunWithOutcome: vi.fn(async (jobId: string, outcome: string) => outcome === 'ok' && applied.has(jobId)),
}))

const { neverAppliedPriceJobIds } = await import('../modelPricingRefresh.js')

const saved = { ...process.env }

beforeEach(() => {
  rows.clear()
  applied.clear()
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('MODEL_API_KEY_') || k.startsWith('MODEL_BASE_URL_') || k.startsWith('ACCOUNT_')) {
      delete process.env[k]
    }
  }
  delete process.env.OPENAI_API_KEY
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
  delete process.env.OPENROUTER_API_KEY
})

afterEach(() => {
  process.env = { ...saved }
})

describe('price jobs run at boot', () => {
  it('runs the rate card on an install with a direct-key supplier until it has applied once', async () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-test'
    rows.set('modelPricingRefresh', { status: 'active' })

    expect(await neverAppliedPriceJobIds()).toEqual(['modelPricingRefresh'])

    applied.add('modelPricingRefresh')
    expect(await neverAppliedPriceJobIds()).toEqual([])
  })

  it('leaves a paused job alone', async () => {
    process.env.MODEL_API_KEY_ANTHROPIC = 'sk-ant-test'
    rows.set('modelPricingRefresh', { status: 'paused' })

    expect(await neverAppliedPriceJobIds()).toEqual([])
  })

  it('does not run on an install with no direct-key supplier', async () => {
    process.env.MODEL_API_KEY_OPENROUTER = 'or-test'
    rows.set('modelPricingRefresh', { status: 'active' })

    expect(await neverAppliedPriceJobIds()).toEqual([])
  })

  it('covers every price-only list that applies: OpenRouter\'s prices too, once OpenRouter is set up', async () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-test'
    process.env.MODEL_API_KEY_OPENROUTER = 'or-test'
    rows.set('modelPricingRefresh', { status: 'active' })
    rows.set('openrouterPricingRefresh', { status: 'active' })

    expect(await neverAppliedPriceJobIds()).toEqual(['modelPricingRefresh', 'openrouterPricingRefresh'])
  })

  it('never includes a price job that is also a listing; that one runs as a listing', async () => {
    process.env.MODEL_API_KEY_OTTOCLOUD = 'occ_test'
    process.env.MODEL_BASE_URL_OTTOCLOUD = 'https://gw.example/v1'
    rows.set('ottocloudPricingRefresh', { status: 'active' })

    expect(await neverAppliedPriceJobIds()).toEqual([])
  })
})
