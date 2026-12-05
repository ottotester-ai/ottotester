/**
 * RunSummaryStats: the four figures, and the line under them when a
 * sign-in or setup step failed. The figures count tests only, so without
 * that line the live card and the detail pane would show "0 failed" for a
 * run whose sign-in failed.
 */
import { render, screen } from '@testing-library/react'
import { describe, it, expect } from 'vitest'

import { RunSummaryStats } from '../RunSummaryStats'

describe('RunSummaryStats', () => {
  it('says a sign-in or setup step failed under the figures, which stay as they are', () => {
    render(<RunSummaryStats summary={{ total: 4, passed: 0, failed: 0, skipped: 4, setupFailed: 1 }} />)

    expect(screen.getByText('A sign-in or setup step failed, so the tests that need it did not run.')).toBeInTheDocument()
    expect(screen.getByText('Failed').previousElementSibling).toHaveTextContent('0')
    expect(screen.getByText('Skipped').previousElementSibling).toHaveTextContent('4')
  })

  it('names how many when more than one failed', () => {
    render(<RunSummaryStats summary={{ total: 4, passed: 0, failed: 0, skipped: 4, setupFailed: 2 }} />)

    expect(screen.getByText('2 sign-in or setup steps failed, so the tests that need them did not run.')).toBeInTheDocument()
  })

  it('shows no setup line when none failed, or on a run saved before the count existed', () => {
    const { rerender } = render(<RunSummaryStats summary={{ total: 4, passed: 4, failed: 0, skipped: 0, setupFailed: 0 }} />)
    expect(screen.queryByText(/sign-in or setup/)).not.toBeInTheDocument()

    rerender(<RunSummaryStats summary={{ total: 4, passed: 3, failed: 1, skipped: 0 }} />)
    expect(screen.queryByText(/sign-in or setup/)).not.toBeInTheDocument()
  })

  it('shows a Not written tile beside the figures when tests were not written, and leaves Total alone', () => {
    render(<RunSummaryStats summary={{ total: 4, passed: 4, failed: 0, skipped: 0, generationFailed: 2 }} />)

    const tile = screen.getByText('Not written')
    expect(tile.previousElementSibling).toHaveTextContent('2')
    expect(tile.parentElement).toHaveAttribute('title', '2 tests were not written, so they did not run.')
    expect(screen.getByText('Total').previousElementSibling).toHaveTextContent('4')
    expect(screen.getByText('Failed').previousElementSibling).toHaveTextContent('0')
  })

  it('shows no Not written tile when every test was written, or on a run saved before the count existed', () => {
    const { rerender } = render(<RunSummaryStats summary={{ total: 4, passed: 4, failed: 0, skipped: 0, generationFailed: 0 }} />)
    expect(screen.queryByText('Not written')).not.toBeInTheDocument()

    rerender(<RunSummaryStats summary={{ total: 4, passed: 4, failed: 0, skipped: 0 }} />)
    expect(screen.queryByText('Not written')).not.toBeInTheDocument()
  })
})
