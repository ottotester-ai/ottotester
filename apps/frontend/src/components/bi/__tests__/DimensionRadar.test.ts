/**
 * `wrapAxisName`: the drill-down radars show the full dimension labels,
 * so long ones wrap to stay inside the small card.
 */
import { describe, it, expect } from 'vitest'
import { wrapAxisName } from '../DimensionRadar'

describe('wrapAxisName', () => {
  it('wraps a long label at spaces', () => {
    expect(wrapAxisName('Finds elements reliably')).toBe('Finds\nelements\nreliably')
    expect(wrapAxisName('Fixed the real cause')).toBe('Fixed the\nreal cause')
  })

  it('leaves a short label on one line', () => {
    expect(wrapAxisName('Testability')).toBe('Testability')
  })

  it('splits a word longer than a line with a hyphen', () => {
    expect(wrapAxisName('Maintainability')).toBe('Maintain-\nability')
  })
})
