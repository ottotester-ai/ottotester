/**
 * The worst-failing tests panel's note says what the panel shows
 * and nothing about future work.
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { StepLevelBreakdown } from '../components/StepLevelBreakdown'

describe('the worst-failing tests panel', () => {
  it('describes what it shows, with no mention of later work', () => {
    render(<StepLevelBreakdown tests={[{ testName: 'checkout works', errorMessage: 'Timed out' }]} />)
    expect(screen.getByText('Error message previews for the tests that fail most in this category.')).toBeInTheDocument()
    expect(screen.queryByText(/follow-up/i)).toBeNull()
  })
})
