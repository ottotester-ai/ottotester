/**
 * The run page's comparison with the last run. When the
 * comparison doesn't apply, a Generation run, the page says so in its
 * own words, with no run id and no "discovery". A failed request still
 * shows its error, so a broken comparison is never passed off as a
 * Generation run.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ComponentProps } from 'react'

vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))

const { RegressionDeltaSection } = await import('../RunDetail')

function renderSection(props: ComponentProps<typeof RegressionDeltaSection>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <RegressionDeltaSection {...props} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('the comparison with the last run', () => {
  it('on a Generation run, says why there is none, with no run id', () => {
    const { container } = renderSection({
      isLoading: false,
      error: null,
      data: { notApplicable: true, runType: 'discovery' },
    })
    expect(container.textContent).toBe(
      'No comparison with the last run. A Generation run writes a new set of tests each time, so there is nothing to compare.',
    )
    expect(screen.getByText('No comparison with the last run.')).toBeInTheDocument()
    expect(container.textContent).not.toMatch(/discovery|runId|regression delta/i)
  })

  it('when the request fails, shows the failure as before, not the Generation sentence', () => {
    const { container } = renderSection({
      isLoading: false,
      error: new Error('Failed to fetch regression delta (503)'),
      data: undefined,
    })
    expect(container.textContent).toBe(
      'Failed to load regression delta: Failed to fetch regression delta (503)',
    )
    expect(screen.queryByText('No comparison with the last run.')).not.toBeInTheDocument()
  })
})
