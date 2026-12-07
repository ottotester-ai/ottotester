/**
 * Checkbox: the three ways screens name and tick it. A click on the box,
 * a click on a `Label` that points at its id, and a click on the text of
 * a `<label>` around it all tick it; Space does too.
 */
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Checkbox, Label } from '@/components/ui'

function Held({ onChange, ...props }: { onChange: (v: boolean) => void; disabled?: boolean; id?: string; 'aria-label'?: string }) {
  const [checked, setChecked] = useState(false)
  return <Checkbox {...props} checked={checked} onCheckedChange={(v) => { onChange(v); setChecked(v) }} />
}

describe('Checkbox', () => {
  it('ticks and unticks on a click, named by aria-label', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Held aria-label="Vision" onChange={onChange} />)
    const box = screen.getByRole('checkbox', { name: 'Vision' })
    await user.click(box)
    expect(onChange).toHaveBeenLastCalledWith(true)
    expect(box).toBeChecked()
    await user.click(box)
    expect(onChange).toHaveBeenLastCalledWith(false)
    expect(box).not.toBeChecked()
  })

  it('ticks from a Label that points at its id', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<><Held id="remember" onChange={onChange} /><Label htmlFor="remember">Remember me</Label></>)
    await user.click(screen.getByText('Remember me'))
    expect(onChange).toHaveBeenLastCalledWith(true)
    expect(screen.getByRole('checkbox', { name: 'Remember me' })).toBeChecked()
  })

  it('ticks from the text of a label around it', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<label><Held onChange={onChange} /> Report console errors</label>)
    await user.click(screen.getByText('Report console errors'))
    expect(onChange).toHaveBeenLastCalledWith(true)
  })

  it('ticks with Space', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Held aria-label="Vision" onChange={onChange} />)
    await user.tab()
    expect(screen.getByRole('checkbox', { name: 'Vision' })).toHaveFocus()
    await user.keyboard(' ')
    expect(onChange).toHaveBeenLastCalledWith(true)
  })

  it('does nothing while disabled', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Held aria-label="Vision" disabled onChange={onChange} />)
    const box = screen.getByRole('checkbox', { name: 'Vision' })
    expect(box).toBeDisabled()
    await user.click(box)
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('Checkbox with its text and a part-picked state', () => {
  it('is named by its children, and a click on that text ticks it', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Checkbox checked={false} onCheckedChange={onChange}>Publish now</Checkbox>)
    expect(screen.getByRole('checkbox', { name: 'Publish now' })).not.toBeChecked()
    await user.click(screen.getByText('Publish now'))
    expect(onChange).toHaveBeenLastCalledWith(true)
  })

  it('reads as mixed when indeterminate, and a click ticks it', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<Checkbox aria-label="Pick all" checked={false} indeterminate onCheckedChange={onChange} />)
    const box = screen.getByRole('checkbox', { name: 'Pick all' }) as HTMLInputElement
    expect(box.indeterminate).toBe(true)
    await user.click(box)
    expect(onChange).toHaveBeenLastCalledWith(true)
  })

  it('shows its title over the box and its text', () => {
    render(<Checkbox checked={false} title="Kept for later runs">Save settings</Checkbox>)
    expect(screen.getByText('Save settings').closest('label')).toHaveAttribute('title', 'Kept for later runs')
  })
})
