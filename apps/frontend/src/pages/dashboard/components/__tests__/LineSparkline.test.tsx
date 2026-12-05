/**
 * LineSparkline — the tiny line sparkline folded into the
 * Pass rate + Test Coverage tiles.
 */
import { render } from '@testing-library/react'
import { describe, it, expect } from 'vitest'
import { LineSparkline, hasSparklineData } from '../LineSparkline'

describe('hasSparklineData', () => {
  it('requires ≥2 finite points with real movement (min ≠ max)', () => {
    expect(hasSparklineData([{ values: [1, 2], className: 'stroke-primary' }])).toBe(true)
    expect(hasSparklineData([{ values: [1], className: 'stroke-primary' }])).toBe(false)
    expect(hasSparklineData([{ values: [], className: 'stroke-primary' }])).toBe(false)
    expect(hasSparklineData([{ values: [NaN, NaN], className: 'stroke-primary' }])).toBe(false)
  })

  it('is false for a flat series (no movement) so uniform data shows no line', () => {
    // An all-passing variant pinned at 100%, or coverage that hasn't
    // moved — flat lines read as noise, so we suppress them.
    expect(hasSparklineData([{ values: [100, 100, 100], className: 'stroke-primary' }])).toBe(false)
    expect(hasSparklineData([{ values: [70, 70], className: 'stroke-primary' }])).toBe(false)
  })

  it('is true when any one of multiple lines has movement', () => {
    expect(
      hasSparklineData([
        { values: [50, 50, 50], className: 'a' }, // flat
        { values: [1, 2, 3], className: 'b' },     // moves
      ]),
    ).toBe(true)
  })
})

describe('LineSparkline', () => {
  it('draws one polyline per line with ≥2 points', () => {
    const { container } = render(
      <LineSparkline
        lines={[
          { values: [10, 20, 30], className: 'stroke-primary' },
          { values: [5, 15, 25], className: 'stroke-green-600' },
        ]}
      />,
    )
    expect(container.querySelectorAll('polyline')).toHaveLength(2)
  })

  it('skips a line with fewer than 2 points', () => {
    const { container } = render(
      <LineSparkline
        lines={[
          { values: [10, 20, 30], className: 'stroke-primary' },
          { values: [5], className: 'stroke-green-600' },
        ]}
      />,
    )
    expect(container.querySelectorAll('polyline')).toHaveLength(1)
  })

  it('renders nothing when there are no finite values at all', () => {
    const { container } = render(
      <LineSparkline lines={[{ values: [], className: 'stroke-primary' }]} />,
    )
    expect(container.querySelector('svg')).toBeNull()
  })

  it('handles a flat series without producing NaN coordinates', () => {
    const { container } = render(
      <LineSparkline lines={[{ values: [50, 50, 50], className: 'stroke-primary' }]} />,
    )
    const poly = container.querySelector('polyline')
    expect(poly).not.toBeNull()
    expect(poly!.getAttribute('points')).not.toMatch(/NaN/)
  })
})

describe('LineSparkline — a live last point', () => {
  it('draws the saved points solid, the step into the live point dashed, and a dot on it', () => {
    const { container } = render(
      <LineSparkline lines={[{ values: [10, 20, 30], className: 'stroke-green-600', liveLast: true, dotClassName: 'bg-green-600' }]} />,
    )
    const [saved, step] = Array.from(container.querySelectorAll('polyline'))
    expect(saved!.getAttribute('points')!.split(' ')).toHaveLength(2)
    expect(saved!.getAttribute('stroke-dasharray')).toBeNull()
    expect(step!.getAttribute('points')!.split(' ')).toHaveLength(2)
    expect(step!.getAttribute('stroke-dasharray')).toBe('3 3')
    const dot = container.querySelector('[data-testid="sparkline-live-dot"]') as HTMLElement
    expect(dot.className).toMatch(/bg-green-600/)
    // At the right end of the line.
    expect(dot.style.left).toBe('calc(100% - 4px)')
  })

  it('leaves a line without a live point as it was: one solid line, no dot', () => {
    const { container } = render(<LineSparkline lines={[{ values: [10, 20, 30], className: 'stroke-primary' }]} />)
    expect(container.querySelectorAll('polyline')).toHaveLength(1)
    expect(container.querySelector('[data-testid="sparkline-live-dot"]')).toBeNull()
  })
})
