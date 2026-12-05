/**
 * Which listing jobs run at boot (`neverListedJobIds`).
 *
 * Decided from each job's own row: a set-up supplier whose listing job is
 * active and has never succeeded. A paused job stays paused through a
 * restart, and a listing that succeeded with nothing in it does not run
 * again on every boot.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const rows = new Map<string, { status: string; lastRunStatus?: string }>()
vi.mock('@server/domain/scheduledJobs/index.js', () => ({
  findByJobId: vi.fn(async (jobId: string) => rows.get(jobId) ?? null),
}))

const { neverListedJobIds } = await import('../modelPricingRefresh.js')
const { __setAvailabilityForTests, __resetAvailability } = await import(
  '@server/application/modelVerification/availability.js'
)

const saved = { ...process.env }

beforeEach(() => {
  rows.clear()
  __resetAvailability()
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

describe('listing jobs run at boot', () => {
  it('runs an active job for a set-up supplier that has never succeeded', async () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-test'
    rows.set('openaiModelList', { status: 'active' })
    rows.set('anthropicModelList', { status: 'active' })

    expect(await neverListedJobIds()).toEqual(['openaiModelList'])
  })

  it('skips a supplier that already has a listing record, whatever its job last did', async () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-test'
    process.env.MODEL_API_KEY_GOOGLE = 'g-test'
    rows.set('openaiModelList', { status: 'active', lastRunStatus: 'succeeded' })
    rows.set('googleModelList', { status: 'active', lastRunStatus: 'succeeded' })
    const at = new Date()
    __setAvailabilityForTests([{ _id: 'google', outcome: 'listed', at, listedAt: at, listedCount: 0, ids: [] }])

    // OpenAI's job succeeded before listings were recorded: it has never
    // listed, so it runs. Google has a record, even an empty one, so it does not.
    expect(await neverListedJobIds()).toEqual(['openaiModelList'])
  })

  it('leaves a paused job alone', async () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-test'
    rows.set('openaiModelList', { status: 'paused' })

    expect(await neverListedJobIds()).toEqual([])
  })

  it('includes the OttoCloud price job once OttoCloud is set up', async () => {
    process.env.MODEL_API_KEY_OTTOCLOUD = 'occ_test'
    process.env.MODEL_BASE_URL_OTTOCLOUD = 'https://gw.example/v1'
    rows.set('ottocloudPricingRefresh', { status: 'active' })

    expect(await neverListedJobIds()).toEqual(['ottocloudPricingRefresh'])
  })
})
