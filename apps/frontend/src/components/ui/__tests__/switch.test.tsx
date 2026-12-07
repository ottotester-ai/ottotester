/**
 * Switch: a click, a click on its text, and Space flip it; a screen reader
 * hears a switch that is on or off; a disabled one doesn't move.
 */
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Switch } from '@/components/ui'

function Held({ onChange, ...props }: { onChange: (v: boolean) => void; disabled?: boolean; children?: string; 'aria-label'?: string }) {
  const [on, setOn] = useState(false)
  return <Switch {...props} checked={on} onCheckedChange={(v) => { onChange(v); setOn(v) }} />
}

describe('Switch', () => {
  it('turns on and off on a click, named by aria-label', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Held aria-label="Keep in sync" onChange={onChange} />)
    const sw = screen.getByRole('switch', { name: 'Keep in sync' })
    expect(sw).not.toBeChecked()
    await user.click(sw)
    expect(onChange).toHaveBeenLastCalledWith(true)
    expect(sw).toBeChecked()
    await user.click(sw)
    expect(onChange).toHaveBeenLastCalledWith(false)
    expect(sw).not.toBeChecked()
  })

  it('turns on from a click on its text, which also names it', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Held onChange={onChange}>Email me</Held>)
    await user.click(screen.getByText('Email me'))
    expect(onChange).toHaveBeenLastCalledWith(true)
    expect(screen.getByRole('switch', { name: 'Email me' })).toBeChecked()
  })

  it('flips with Space', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Held aria-label="Keep in sync" onChange={onChange} />)
    await user.tab()
    expect(screen.getByRole('switch')).toHaveFocus()
    await user.keyboard(' ')
    expect(onChange).toHaveBeenLastCalledWith(true)
  })

  it('stays put when disabled', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Held aria-label="Keep in sync" disabled onChange={onChange} />)
    const sw = screen.getByRole('switch')
    expect(sw).toBeDisabled()
    await user.click(sw)
    expect(onChange).not.toHaveBeenCalled()
  })
})
