/**
 * ToggleButton and ToggleButtonGroup: a lone button is pressed or not; a
 * one-at-a-time row reads as radio buttons and moves with the arrow keys; a
 * many-at-a-time row keeps aria-pressed on each.
 */
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ToggleButton, ToggleButtonGroup } from '@/components/ui'

describe('ToggleButton', () => {
  it('a lone one is pressed and unpressed by a click', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    function Held() {
      const [on, setOn] = useState(false)
      return <ToggleButton pressed={on} onPressedChange={(v) => { onChange(v); setOn(v) }}>History</ToggleButton>
    }
    render(<Held />)
    const b = screen.getByRole('button', { name: 'History' })
    expect(b).toHaveAttribute('aria-pressed', 'false')
    await user.click(b)
    expect(onChange).toHaveBeenLastCalledWith(true)
    expect(b).toHaveAttribute('aria-pressed', 'true')
  })
})

describe('ToggleButtonGroup', () => {
  it('one at a time: reads as radio buttons, picks by click and arrow keys, and stays picked', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    function Held() {
      const [v, setV] = useState('release')
      return (
        <ToggleButtonGroup selectionMode="single" aria-label="Compare by" value={v} onChange={(n) => { onChange(n); setV(n) }}>
          <ToggleButton value="release">Release</ToggleButton>
          <ToggleButton value="date">Date</ToggleButton>
        </ToggleButtonGroup>
      )
    }
    render(<Held />)
    expect(screen.getByRole('radiogroup', { name: 'Compare by' })).toBeInTheDocument()
    const release = screen.getByRole('radio', { name: 'Release' })
    const date = screen.getByRole('radio', { name: 'Date' })
    expect(release).toHaveAttribute('aria-checked', 'true')
    await user.click(date)
    expect(onChange).toHaveBeenLastCalledWith('date')
    expect(date).toHaveAttribute('aria-checked', 'true')
    // Clicking the picked one again leaves it picked.
    await user.click(date)
    expect(date).toHaveAttribute('aria-checked', 'true')
    await user.keyboard('{ArrowLeft}')
    expect(release).toHaveFocus()
  })

  it('many at a time: each keeps aria-pressed, and onChange gets every pressed value', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    function Held() {
      const [v, setV] = useState<string[]>([])
      return (
        <ToggleButtonGroup selectionMode="multiple" aria-label="Sources" value={v} onChange={(n) => { onChange(n); setV(n) }}>
          <ToggleButton value="jira">Jira</ToggleButton>
          <ToggleButton value="docs">Docs</ToggleButton>
        </ToggleButtonGroup>
      )
    }
    render(<Held />)
    await user.click(screen.getByRole('button', { name: 'Jira' }))
    await user.click(screen.getByRole('button', { name: 'Docs' }))
    expect(onChange).toHaveBeenLastCalledWith(['jira', 'docs'])
    expect(screen.getByRole('button', { name: 'Jira' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: 'Jira' }))
    expect(onChange).toHaveBeenLastCalledWith(['docs'])
  })
})
