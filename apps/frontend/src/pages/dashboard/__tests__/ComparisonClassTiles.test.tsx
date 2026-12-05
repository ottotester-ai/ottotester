/**
 * ComparisonClassTiles rendering tests — the six
 * always-visible diff-class count tiles on the Compare screen.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ComparisonClassTiles } from '../components/ComparisonClassTiles'
import type { ComparisonClass } from '@/types'

function counts(
  partial: Partial<Record<ComparisonClass, number>>,
): Record<ComparisonClass, number> {
  return {
    regressions: 0,
    fixes: 0,
    stablePass: 0,
    stableFail: 0,
    added: 0,
    removed: 0,
    ...partial,
  }
}

describe('ComparisonClassTiles', () => {
  it('renders all six classes with their counts', () => {
    render(
      <ComparisonClassTiles
        counts={counts({
          regressions: 3,
          fixes: 1,
          stablePass: 204,
          stableFail: 2,
          added: 5,
          removed: 1,
        })}
        active="regressions"
        onSelect={vi.fn()}
      />,
    )
    expect(screen.getByTestId('comparison-tile-regressions')).toHaveTextContent('3')
    expect(screen.getByTestId('comparison-tile-fixes')).toHaveTextContent('1')
    expect(screen.getByTestId('comparison-tile-stablePass')).toHaveTextContent('204')
    expect(screen.getByTestId('comparison-tile-stableFail')).toHaveTextContent('2')
    expect(screen.getByTestId('comparison-tile-added')).toHaveTextContent('5')
    expect(screen.getByTestId('comparison-tile-removed')).toHaveTextContent('1')
  })

  it('marks the active tile with aria-pressed=true', () => {
    render(
      <ComparisonClassTiles
        counts={counts({})}
        active="fixes"
        onSelect={vi.fn()}
      />,
    )
    expect(screen.getByTestId('comparison-tile-fixes')).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByTestId('comparison-tile-regressions')).toHaveAttribute(
      'aria-pressed',
      'false',
    )
  })

  it('calls onSelect with the clicked class', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(
      <ComparisonClassTiles
        counts={counts({ added: 5 })}
        active="regressions"
        onSelect={onSelect}
      />,
    )
    await user.click(screen.getByTestId('comparison-tile-added'))
    expect(onSelect).toHaveBeenCalledWith('added')
  })
})
