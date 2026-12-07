/**
 * The run page's title and kind badge. The title follows the
 * rule the Runs list uses (`runTitle`), read from the run document's
 * recorded kind, so the two always name a run alike. The badge shows the
 * kind in plain words, and only on a suite run, where the title is the
 * suite's name and doesn't already say it.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ComponentProps } from 'react'
import type { TrendsRunEntry } from '@/types'

vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))
// The PDF buttons are their own feature; they only need to stay out of the way.
vi.mock('@/components/DownloadPdfButton', () => ({ DownloadPdfButton: () => null }))
vi.mock('@/components/EmailPdfButton', () => ({ EmailPdfButton: () => null }))

const { RunHeader } = await import('../RunDetail')

const entry = (over: Partial<TrendsRunEntry> = {}): TrendsRunEntry => ({
  runId: 'run-1', createdAt: '2026-11-11T12:00:00.000Z', tags: {}, runType: 'replay',
  totalTests: 10, passed: 9, failed: 1, skipped: 0, flaky: 0, durationMs: 60_000, passRate: 0.9,
  ...over,
})

function renderHeader(props: Partial<ComponentProps<typeof RunHeader>>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <RunHeader
          runId="run-1" current={entry()} prior={null} next={null} variantId="v-1" wp={p => p}
          testSuiteId={null} suiteName={null} suiteIsLoading={false}
          {...props}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return screen.getByRole('heading', { level: 1 }).textContent
}

describe('the run page title', () => {
  it('reads "Generation" for a run that planned or wrote tests, with no badge repeating it', () => {
    expect(renderHeader({ current: entry({ runType: 'discovery' }), runType: 'discovery' })).toBe('Generation')
    expect(screen.queryByText('Generation', { selector: ':not(h1)' })).toBeNull()
    expect(screen.queryByText(/discovery/i)).toBeNull()
  })

  it('reads "Replay" for a run that replayed tests, with no badge repeating it', () => {
    expect(renderHeader({ runType: 'replay' })).toBe('Replay')
    expect(screen.getAllByText('Replay')).toHaveLength(1)
  })

  it('is the suite\'s name on a suite run, with a "Replay" badge beside it', () => {
    expect(renderHeader({ runType: 'replay', testSuiteId: 's-1', suiteName: 'Checkout' })).toBe('Checkout')
    expect(screen.getByText('Replay')).toBeInTheDocument()
  })

  it('reads "Test Suite Run" when the suite is gone', () => {
    expect(renderHeader({ runType: 'replay', testSuiteId: 's-1', suiteName: null })).toBe('Test Suite Run')
  })

  it('keeps "Loading suite…" while the run or its suite loads', () => {
    expect(renderHeader({ testSuiteId: 's-1', suiteIsLoading: true })).toBe('Loading suite…')
  })

  it('reads "Test Run" for a run from before kinds were recorded', () => {
    expect(renderHeader({ runType: undefined })).toBe('Test Run')
  })
})

// The trends list the page navigates by covers recent runs only, so an
// older run has no trends row. Its title and badge come from the run
// document all the same.
describe('the run page title for a run the trends list doesn\'t cover', () => {
  it('reads "Generation" from the run document', () => {
    expect(renderHeader({ current: null, runType: 'discovery' })).toBe('Generation')
  })

  it('is the suite\'s name, with its kind badge, on a suite run', () => {
    expect(renderHeader({ current: null, runType: 'replay', testSuiteId: 's-1', suiteName: 'Checkout' })).toBe('Checkout')
    expect(screen.getByText('Replay')).toBeInTheDocument()
  })

  it('keeps "Loading suite…" while the run document loads', () => {
    expect(renderHeader({ current: null, suiteIsLoading: true })).toBe('Loading suite…')
  })
})

describe('the detailed test results action', () => {
  it("is a link to the run's report", () => {
    renderHeader({ runType: 'replay' })
    expect(screen.getByRole('link', { name: /Detailed test results/ })).toHaveAttribute('href', '/runs/run-1/report')
  })
})
