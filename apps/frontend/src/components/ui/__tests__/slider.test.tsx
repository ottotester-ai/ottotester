/**
 * Slider — named by its label, moved by the keys, and reports a number.
 */
import { useState } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'

import { Slider } from '../slider'

function Host({ onSpy }: { onSpy: (v: number) => void }) {
  const [v, setV] = useState(0.5)
  return <Slider label="Temperature" minValue={0} maxValue={1} step={0.1} value={v} onChange={(n) => { setV(n); onSpy(n) }} />
}

describe('Slider', () => {
  it('is named by its label and says its value and limits', () => {
    render(<Host onSpy={() => {}} />)
    // React Aria's thumb holds a native range input, which says its own
    // value and limits.
    const thumb = screen.getByRole('slider', { name: 'Temperature' }) as HTMLInputElement
    expect(thumb.value).toBe('0.5')
    expect(thumb.min).toBe('0')
    expect(thumb.max).toBe('1')
  })

  it('the arrow keys move it by step, Home and End to the ends', async () => {
    const spy = vi.fn()
    render(<Host onSpy={spy} />)
    await userEvent.tab()
    await userEvent.keyboard('{ArrowRight}')
    expect(spy).toHaveBeenLastCalledWith(0.6)
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}')
    expect(spy).toHaveBeenLastCalledWith(0.4)
    await userEvent.keyboard('{End}')
    expect(spy).toHaveBeenLastCalledWith(1)
    await userEvent.keyboard('{Home}')
    expect(spy).toHaveBeenLastCalledWith(0)
  })

  it('Page Up and Page Down move it by a tenth of the range', async () => {
    const spy = vi.fn()
    function Wide() {
      const [v, setV] = useState(50)
      return <Slider aria-label="Volume" minValue={0} maxValue={100} value={v} onChange={(n) => { setV(n); spy(n) }} />
    }
    render(<Wide />)
    await userEvent.tab()
    await userEvent.keyboard('{PageUp}')
    expect(spy).toHaveBeenLastCalledWith(60)
    await userEvent.keyboard('{PageDown}{PageDown}')
    expect(spy).toHaveBeenLastCalledWith(40)
  })
})
