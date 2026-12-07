/**
 * RadioGroup: picks by a click on the circle or its text, moves and picks
 * with the arrow keys, is one Tab stop, and is named by `label` or
 * `aria-label`.
 */
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Radio, RadioGroup } from '@/components/ui'

function Held({ onChange, label, ariaLabel, disabledValue }: { onChange: (v: string) => void; label?: string; ariaLabel?: string; disabledValue?: string }) {
  const [v, setV] = useState('chromium')
  return (
    <>
      <RadioGroup label={label} aria-label={ariaLabel} value={v} onChange={(n) => { onChange(n); setV(n) }}>
        {['chromium', 'firefox', 'webkit'].map((b) => (
          <Radio key={b} value={b} disabled={b === disabledValue}>{b}</Radio>
        ))}
      </RadioGroup>
      <button type="button">after</button>
    </>
  )
}

describe('RadioGroup', () => {
  it('is named by its label, and each choice by its text', () => {
    render(<Held label="Browser" onChange={vi.fn()} />)
    expect(screen.getByRole('radiogroup', { name: 'Browser' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'firefox' })).not.toBeChecked()
    expect(screen.getByRole('radio', { name: 'chromium' })).toBeChecked()
  })

  it('is named by aria-label when no label is shown', () => {
    render(<Held ariaLabel="Browser" onChange={vi.fn()} />)
    expect(screen.getByRole('radiogroup', { name: 'Browser' })).toBeInTheDocument()
  })

  it('picks a choice from a click on its text', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Held ariaLabel="Browser" onChange={onChange} />)
    await user.click(screen.getByText('webkit'))
    expect(onChange).toHaveBeenLastCalledWith('webkit')
    expect(screen.getByRole('radio', { name: 'webkit' })).toBeChecked()
  })

  it('is one Tab stop, and the arrow keys move and pick', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Held ariaLabel="Browser" onChange={onChange} />)
    await user.tab()
    expect(screen.getByRole('radio', { name: 'chromium' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(onChange).toHaveBeenLastCalledWith('firefox')
    expect(screen.getByRole('radio', { name: 'firefox' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'after' })).toHaveFocus()
  })

  it("won't pick a disabled choice", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Held ariaLabel="Browser" disabledValue="webkit" onChange={onChange} />)
    await user.click(screen.getByText('webkit'))
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByRole('radio', { name: 'webkit' })).toBeDisabled()
  })
})
