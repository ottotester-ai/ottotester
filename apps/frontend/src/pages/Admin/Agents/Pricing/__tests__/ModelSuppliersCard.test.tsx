/**
 * The "Where models come from" card on its own, rendered in React's strict
 * mode. Strict mode mounts every component twice in development, which is
 * what left the Refresh now button stuck on "Checking…": the card's "still on
 * screen" flag was cleared by the first unmount and never set back.
 */
import { StrictMode } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { ModelSupplierStatus } from '@/lib/api'

const jobs = vi.hoisted(() => ({ runNow: vi.fn(), get: vi.fn() }))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return { ...actual, adminScheduledJobsAPI: { ...actual.adminScheduledJobsAPI, runNow: jobs.runNow, get: jobs.get } }
})

// The reader's profile zone. UTC unless a test sets another.
const tzState = vi.hoisted(() => ({ value: 'UTC' }))
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => tzState.value }))

const { ModelSuppliersCard } = await import('../ModelSuppliersCard')

function supplier(id: string, name: string, state: string, extra: Record<string, unknown> = {}): ModelSupplierStatus {
  return { supplier: id, name, state, listedCount: 0, keySetting: `MODEL_API_KEY_${id.toUpperCase()}`, ...extra } as ModelSupplierStatus
}

/** OttoCloud ready, OpenAI's key rejected, the others with no key. */
const SUPPLIERS = [
  supplier('ottocloud', 'OttoCloud', 'ready', { listedCount: 396, listedAt: new Date().toISOString(), listingJobId: 'ottocloudPricingRefresh', keySetting: 'MODEL_API_KEY_OTTOCLOUD' }),
  supplier('openai', 'OpenAI', 'keyRejected', { listingJobId: 'openaiModelList' }),
  supplier('openrouter', 'OpenRouter', 'noKey', { listingJobId: 'openrouterPricingRefresh' }),
  supplier('anthropic', 'Anthropic', 'noKey'),
  supplier('google', 'Google', 'noKey'),
]

function renderCard(onListed = vi.fn(), suppliers: ModelSupplierStatus[] = SUPPLIERS) {
  const utils = render(
    <StrictMode>
      <MemoryRouter>
        <ModelSuppliersCard suppliers={suppliers} onListed={onListed} />
      </MemoryRouter>
    </StrictMode>,
  )
  return { ...utils, onListed }
}

function finishedRun(status: 'succeeded' | 'failed', errorSummary: string | null = null) {
  return { job: {}, recentRuns: [{ runId: 'r1', status, completedAt: new Date().toISOString(), errorSummary }] }
}

beforeEach(() => {
  jobs.runNow.mockReset().mockResolvedValue({ runId: 'r1' })
  jobs.get.mockReset()
  tzState.value = 'UTC'
})

describe('ModelSuppliersCard', () => {
  it('says "today" only for today in the reader\'s profile zone', () => {
    // 16:00 UTC on Nov 11 is 08:00 on Nov 11 in Los Angeles. A listing at
    // 06:30 UTC that morning was 22:30 on Nov 10 there.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-11T16:00:00Z'))
    try {
      const listed = [supplier('ottocloud', 'OttoCloud', 'ready', { listedCount: 396, listedAt: '2026-11-11T06:30:00Z', listingJobId: 'ottocloudPricingRefresh' })]

      const utc = renderCard(vi.fn(), listed)
      expect(screen.getByText(/396 models · listed today at/)).toBeInTheDocument()
      utc.unmount()

      tzState.value = 'America/Los_Angeles'
      renderCard(vi.fn(), listed)
      expect(screen.getByText(/396 models · listed Nov 10 at 10:30\sPM/)).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows OttoCloud and folds the other set-up suppliers to their names until opened', () => {
    renderCard()
    expect(screen.getByText('Where models come from')).toBeInTheDocument()
    expect(screen.getByText('396 models', { exact: false })).toBeInTheDocument()
    // OpenAI is set up (its key was turned down); the three with no key are left out.
    expect(screen.getByText('OpenAI')).toBeInTheDocument()
    expect(screen.queryByText(/OpenRouter|Anthropic|Google/)).not.toBeInTheDocument()
    expect(screen.queryByText('Key rejected')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Other suppliers/i }))

    // A soft red status, on a span inside the paragraph.
    expect(screen.getByText('● Key rejected')).toHaveClass('rounded-full', 'bg-red-100')
    expect(screen.getByText(/then press Refresh now/)).toBeInTheDocument()
    expect(screen.queryByText(/List now/)).not.toBeInTheDocument()
    expect(screen.queryByText('No key')).not.toBeInTheDocument()
  })

  it('shows only OttoCloud, with no Other suppliers line, when nothing else is set up', () => {
    renderCard(vi.fn(), [SUPPLIERS[0], ...SUPPLIERS.slice(2)])
    expect(screen.getByText('OttoCloud')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Other suppliers/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/OpenRouter|Anthropic|Google/)).not.toBeInTheDocument()
  })

  it('shows a set-up supplier open, and nothing else, when OttoCloud is not set up', () => {
    renderCard(vi.fn(), [
      supplier('ottocloud', 'OttoCloud', 'noKey'),
      supplier('openai', 'OpenAI', 'ready', { listedCount: 62, listedAt: new Date().toISOString(), listingJobId: 'openaiModelList' }),
      supplier('anthropic', 'Anthropic', 'noKey'),
    ])
    expect(screen.getByText('OpenAI')).toBeInTheDocument()
    expect(screen.getByText('62 models', { exact: false })).toBeInTheDocument()
    expect(screen.queryByText('OttoCloud')).not.toBeInTheDocument()
    expect(screen.queryByText('Anthropic')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Other suppliers/i })).not.toBeInTheDocument()
  })

  it('says where to start when no supplier is set up', () => {
    renderCard(vi.fn(), SUPPLIERS.map(s => ({ ...s, state: 'noKey' }) as ModelSupplierStatus))
    expect(screen.getByText(/No model supplier is set up yet/)).toBeInTheDocument()
    expect(screen.getByText(/Environment variables help page/)).toBeInTheDocument()
    expect(screen.queryByText('OttoCloud')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Refresh now' })).not.toBeInTheDocument()
  })

  it('runs the job from Refresh now, shows the result, reloads, and gives the button back', async () => {
    jobs.get.mockResolvedValue(finishedRun('succeeded'))
    const { onListed } = renderCard()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }))

    await waitFor(() => expect(jobs.runNow).toHaveBeenCalledWith('ottocloudPricingRefresh'))
    expect(await screen.findByText('Updated.', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(onListed).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Refresh now' })).toBeEnabled()
  })

  it('shows why a run failed, and gives the button back', async () => {
    jobs.get.mockResolvedValue(finishedRun('failed', 'could not reach the gateway: ECONNREFUSED'))
    renderCard()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }))

    expect(await screen.findByText(/The list check failed: could not reach the gateway/, {}, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Refresh now' })).toBeEnabled()
  })

  it('does nothing more when the card goes away while the run is starting', async () => {
    let start!: (v: { runId: string }) => void
    jobs.runNow.mockReturnValue(new Promise(resolve => { start = resolve }))
    const { onListed, unmount } = renderCard()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }))
    unmount()
    start({ runId: 'r1' })

    await new Promise(resolve => setTimeout(resolve, 2500))
    expect(jobs.get).not.toHaveBeenCalled()
    expect(onListed).not.toHaveBeenCalled()
  })

  it('does not reload when the card goes away while it checks on the run', async () => {
    let answer!: (v: unknown) => void
    jobs.get.mockReturnValue(new Promise(resolve => { answer = resolve }))
    const { onListed, unmount } = renderCard()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }))
    await waitFor(() => expect(jobs.get).toHaveBeenCalled(), { timeout: 5000 })
    unmount()
    answer(finishedRun('succeeded'))

    await new Promise(resolve => setTimeout(resolve, 50))
    expect(onListed).not.toHaveBeenCalled()
  })
})
