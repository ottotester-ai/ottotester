/**
 * Tests for the hint-efficacy report's slice-6-specific UI piece —
 * the corpus rollup strip. The generic table and the
 * shared formatters it reuses are covered by the quality-report
 * tests; this file only exercises what's new.
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { EfficacyCorpusRollup } from '@/lib/api'
import { EfficacyRollup } from '../EfficacyRollup'

const ROLLUP: EfficacyCorpusRollup = {
  corpusSize: 42,
  effectiveCount: 12,
  deadWeightCount: 5,
  unratedCount: 25,
  totalAdoptions: 310,
  thresholds: { ratedMinAdoptions: 15, priorMean: 0.5 },
}

describe('EfficacyRollup', () => {
  it('renders the corpus size and the three bucket counts', () => {
    render(<EfficacyRollup rollup={ROLLUP} />)
    expect(screen.getByText('42')).toBeInTheDocument()
    expect(screen.getByText('12')).toBeInTheDocument()
    expect(screen.getByText('5')).toBeInTheDocument()
    expect(screen.getByText('25')).toBeInTheDocument()
  })

  it('echoes the server-supplied thresholds without re-deriving them', () => {
    render(<EfficacyRollup rollup={ROLLUP} />)
    // The adoption floor is shown straight from the payload.
    expect(screen.getByText(/< 15 adoptions/)).toBeInTheDocument()
    // The prior mean is rendered as a percentage in the explainer.
    expect(screen.getByText(/neutral 50% prior/)).toBeInTheDocument()
  })

  it('reflects a non-default tuned prior from the payload', () => {
    render(
      <EfficacyRollup
        rollup={{ ...ROLLUP, thresholds: { ratedMinAdoptions: 20, priorMean: 0.25 } }}
      />,
    )
    expect(screen.getByText(/< 20 adoptions/)).toBeInTheDocument()
    expect(screen.getByText(/neutral 25% prior/)).toBeInTheDocument()
  })
})
