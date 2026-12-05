/**
 * Render tests for the dimension meaning surfaces: the legend
 * shown under each quality radar + on the drill-down card, and the
 * report column header. Covers the AC's "tooltip content + V/V tag for
 * one dimension, per tab" — parametrized over all three stages — plus
 * the score column and the hover reveal.
 */
import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { DimensionLegend, DimensionHeader } from '../DimensionLegend'
import {
  DIMENSION_DEFINITIONS,
  PLANNER_DIMENSION_IDS,
  GENERATOR_DIMENSION_IDS,
  HEALER_DIMENSION_IDS,
} from '../dimensionDefinitions'

// One representative dimension per tab — the per-tab assertions run
// against each so a regression in any single stage's legend is caught.
const PER_TAB = [
  { tab: 'Plan', ids: PLANNER_DIMENSION_IDS, sample: 'oracleQuality' as const },
  { tab: 'Test', ids: GENERATOR_DIMENSION_IDS, sample: 'behaviorCorrectness' as const },
  { tab: 'Heal', ids: HEALER_DIMENSION_IDS, sample: 'repairCorrectness' as const },
]

describe('DimensionLegend — per tab', () => {
  for (const { tab, ids, sample } of PER_TAB) {
    it(`${tab}: shows each dimension's label, V/V tag, weight, and hover meaning`, () => {
      render(<DimensionLegend dimensionIds={[...ids]} />)
      const def = DIMENSION_DEFINITIONS[sample]

      // Label + weight are visible at a glance. (Weight uses getAllBy —
      // a stage can repeat a weight, e.g. the generator's two 10%
      // dimensions.)
      expect(screen.getByText(def.label)).toBeInTheDocument()
      expect(screen.getAllByText(`${def.weight}%`).length).toBeGreaterThan(0)

      // Exactly one validation tag per stage; at least one verification.
      expect(screen.getAllByText('Validation')).toHaveLength(1)
      expect(screen.getAllByText('Verification').length).toBeGreaterThan(0)

      // The plain-language description is hidden until the info icon is
      // focused/hovered, then revealed.
      const firstWord = def.plainDescription.split(' ').slice(0, 4).join(' ')
      expect(screen.queryByText(new RegExp(firstWord, 'i'))).not.toBeInTheDocument()
      fireEvent.focus(screen.getByRole('button', { name: `What ${def.label} means` }))
      expect(screen.getByText(new RegExp(firstWord, 'i'))).toBeInTheDocument()
    })
  }
})

describe('DimensionLegend — drill-down scores', () => {
  it('shows the per-run score when values are provided, N/A for null', () => {
    render(
      <DimensionLegend
        dimensionIds={['repairCorrectness', 'patchMinimality']}
        values={{ repairCorrectness: 3.4, patchMinimality: null }}
      />,
    )
    expect(screen.getByText('3.4')).toBeInTheDocument()
    expect(screen.getByText('N/A')).toBeInTheDocument()
  })

  it('renders nothing for an empty / unknown id list', () => {
    const { container } = render(<DimensionLegend dimensionIds={['notADimension']} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('DimensionHeader — report column', () => {
  it('renders the shared label and reveals the meaning on hover', () => {
    render(
      <table>
        <thead>
          <tr>
            <th>
              <DimensionHeader id="locatorStrategy" />
            </th>
          </tr>
        </thead>
      </table>,
    )
    // The header shows the one shared label, not a shorter name…
    expect(screen.getByText('Finds elements reliably')).toBeInTheDocument()
    // …and the icon's tooltip carries the plain meaning.
    fireEvent.focus(screen.getByRole('button', { name: 'What Finds elements reliably means' }))
    expect(screen.getByText(/survives small UI changes/i)).toBeInTheDocument()
  })
})
