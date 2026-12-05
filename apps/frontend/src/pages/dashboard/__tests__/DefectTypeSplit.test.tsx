/**
 * Tests for the product-vs-broken defect split on the run failure
 * panel: the `classifyDefect` / `defectCounts` helpers and the
 * `DefectTypeSplit` component.
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import {
  DefectTypeSplit,
  classifyDefect,
  defectCounts,
} from '../components/DefectTypeSplit'
import type { FailureSummaryResponse } from '@/types'

function summary(
  byCategory: { errorType: string; count: number }[],
): FailureSummaryResponse {
  return {
    runId: 'run-1',
    runType: 'replay',
    totalFailures: byCategory.reduce((s, c) => s + c.count, 0),
    byCategory: byCategory.map((c) => ({
      errorType: c.errorType,
      count: c.count,
      tests: [],
      truncated: false,
    })),
  }
}

describe('classifyDefect', () => {
  it('classes assertion-failure as a product defect', () => {
    expect(classifyDefect('assertion-failure')).toBe('product')
  })

  it('classes selector / timeout / navigation / network errors as broken', () => {
    for (const t of [
      'selector-not-found',
      'timeout',
      'navigation-error',
      'network-error',
    ]) {
      expect(classifyDefect(t)).toBe('broken')
    }
  })

  it('classes unknown and unrecognized types as uncategorized', () => {
    expect(classifyDefect('unknown')).toBe('uncategorized')
    expect(classifyDefect('uncategorized')).toBe('uncategorized')
    expect(classifyDefect('some-future-type')).toBe('uncategorized')
  })
})

describe('defectCounts', () => {
  it('sums per-category counts into the three classes', () => {
    expect(
      defectCounts(
        summary([
          { errorType: 'assertion-failure', count: 4 },
          { errorType: 'selector-not-found', count: 9 },
          { errorType: 'timeout', count: 5 },
          { errorType: 'unknown', count: 2 },
        ]),
      ),
    ).toEqual({ product: 4, broken: 14, uncategorized: 2 })
  })
})

describe('DefectTypeSplit', () => {
  it('renders the product and broken counts', () => {
    render(
      <DefectTypeSplit
        summary={summary([
          { errorType: 'assertion-failure', count: 4 },
          { errorType: 'selector-not-found', count: 14 },
        ])}
      />,
    )
    expect(screen.getByText('4')).toBeInTheDocument()
    expect(screen.getByText('product defects')).toBeInTheDocument()
    expect(screen.getByText('14')).toBeInTheDocument()
    expect(screen.getByText('broken')).toBeInTheDocument()
  })

  it('singularizes the product-defect label for a count of 1', () => {
    render(
      <DefectTypeSplit
        summary={summary([{ errorType: 'assertion-failure', count: 1 }])}
      />,
    )
    expect(screen.getByText('product defect')).toBeInTheDocument()
  })

  it('hides the uncategorized figure when its count is 0', () => {
    render(
      <DefectTypeSplit
        summary={summary([{ errorType: 'assertion-failure', count: 3 }])}
      />,
    )
    expect(screen.queryByText('uncategorized')).not.toBeInTheDocument()
  })

  it('shows the uncategorized figure when there are unclassified failures', () => {
    render(
      <DefectTypeSplit summary={summary([{ errorType: 'unknown', count: 2 }])} />,
    )
    expect(screen.getByText('uncategorized')).toBeInTheDocument()
  })

  it('renders nothing when the run had no failures', () => {
    const { container } = render(<DefectTypeSplit summary={summary([])} />)
    expect(container).toBeEmptyDOMElement()
  })
})
