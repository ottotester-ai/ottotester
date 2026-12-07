/**
 * NumberField — the shared number box. Pins the number it hands the
 * screen, the empty box, the arrow keys, and that it never pulls a value
 * into a range by itself.
 */
import { useState } from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'

import { I18nProvider } from 'react-aria-components'
import { NumberField } from '../numberField'

function Host({ initial, step, onSpy }: { initial?: number; step?: number; onSpy?: (v: number | undefined) => void }) {
  const [v, setV] = useState<number | undefined>(initial)
  return (
    <NumberField
      label="Retries"
      step={step}
      value={v}
      onChange={(next) => {
        setV(next)
        onSpy?.(next)
      }}
    />
  )
}

describe('NumberField', () => {
  it('hands the screen a number when focus leaves', async () => {
    const spy = vi.fn()
    render(<Host onSpy={spy} />)
    const box = screen.getByRole('textbox', { name: 'Retries' })
    await userEvent.type(box, '1500')
    await userEvent.tab()
    expect(spy).toHaveBeenLastCalledWith(1500)
    // No thousands separator.
    expect(box).toHaveValue('1500')
  })

  it('hands the screen undefined for an empty box', async () => {
    const spy = vi.fn()
    render(<Host initial={3} onSpy={spy} />)
    const box = screen.getByRole('textbox', { name: 'Retries' })
    await userEvent.clear(box)
    await userEvent.tab()
    expect(spy).toHaveBeenLastCalledWith(undefined)
    expect(box).toHaveValue('')
  })

  it('refuses letters', async () => {
    render(<Host />)
    const box = screen.getByRole('textbox', { name: 'Retries' })
    await userEvent.type(box, '4x')
    expect(box).toHaveValue('4')
  })

  it('the arrow keys step by step', () => {
    const spy = vi.fn()
    render(<Host initial={10} step={5} onSpy={spy} />)
    const box = screen.getByRole('textbox', { name: 'Retries' })
    fireEvent.keyDown(box, { key: 'ArrowUp' })
    expect(spy).toHaveBeenLastCalledWith(15)
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    expect(spy).toHaveBeenLastCalledWith(5)
  })

  it('keeps a typed value between steps when focus leaves', async () => {
    const spy = vi.fn()
    render(<Host step={5} onSpy={spy} />)
    const box = screen.getByRole('textbox', { name: 'Retries' })
    await userEvent.type(box, '12')
    await userEvent.tab()
    expect(spy).toHaveBeenLastCalledWith(12)
    expect(box).toHaveValue('12')
  })

  it('steps a typed value by step, and a decimal step without float noise', async () => {
    const spy = vi.fn()
    render(<Host step={0.01} onSpy={spy} />)
    const box = screen.getByRole('textbox', { name: 'Retries' })
    await userEvent.type(box, '0.1')
    fireEvent.keyDown(box, { key: 'ArrowUp' })
    expect(spy).toHaveBeenLastCalledWith(0.11)
  })

  it('steps a number typed in the viewer\'s own digits, not the old value', async () => {
    const spy = vi.fn()
    render(
      <I18nProvider locale="ar-EG">
        <Host initial={1000} step={50} onSpy={spy} />
      </I18nProvider>,
    )
    const box = screen.getByRole('textbox', { name: 'Retries' })
    await userEvent.clear(box)
    await userEvent.type(box, '٢٠٠٠')
    fireEvent.keyDown(box, { key: 'ArrowUp' })
    expect(spy).toHaveBeenLastCalledWith(2050)
  })

  it('reports only when left, by default', async () => {
    const spy = vi.fn()
    render(<Host onSpy={spy} />)
    await userEvent.type(screen.getByRole('textbox', { name: 'Retries' }), '15')
    expect(spy).not.toHaveBeenCalled()
  })

  it('with reportWhileTyping, reports each whole number as it is typed, and waits on partial text', async () => {
    const spy = vi.fn()
    function Live() {
      const [v, setV] = useState<number | undefined>(undefined)
      return <NumberField aria-label="Total" reportWhileTyping value={v} onChange={(n) => { setV(n); spy(n) }} />
    }
    render(<Live />)
    const box = screen.getByRole('textbox', { name: 'Total' })
    await userEvent.type(box, '15')
    expect(spy.mock.calls.map((c) => c[0])).toEqual([1, 15])
    // "15." isn't how 15 is written, so it waits, and the dot stays.
    await userEvent.type(box, '.')
    expect(box).toHaveValue('15.')
    expect(spy).toHaveBeenLastCalledWith(15)
    await userEvent.type(box, '5')
    expect(spy).toHaveBeenLastCalledWith(15.5)
    expect(box).toHaveValue('15.5')
  })

  it('treats unfinished text as empty when the box is left, never putting the old number back', async () => {
    const spy = vi.fn()
    render(<Host initial={25} onSpy={spy} />)
    const box = screen.getByRole('textbox', { name: 'Retries' })
    await userEvent.clear(box)
    await userEvent.type(box, '-')
    await userEvent.tab()
    expect(spy).toHaveBeenLastCalledWith(undefined)
    expect(box).toHaveValue('')
  })

  it('does the same on Enter', async () => {
    const spy = vi.fn()
    render(<Host initial={25} onSpy={spy} />)
    const box = screen.getByRole('textbox', { name: 'Retries' })
    await userEvent.clear(box)
    await userEvent.type(box, '.{Enter}')
    expect(spy).toHaveBeenLastCalledWith(undefined)
    expect(box).toHaveValue('')
  })

  it('keeps a large or negative value as typed: it has no limits', async () => {
    const spy = vi.fn()
    render(<Host onSpy={spy} />)
    const box = screen.getByRole('textbox', { name: 'Retries' })
    await userEvent.type(box, '-99999')
    await userEvent.tab()
    expect(spy).toHaveBeenLastCalledWith(-99999)
  })

  it('keeps small decimals', async () => {
    const spy = vi.fn()
    render(<Host onSpy={spy} />)
    await userEvent.type(screen.getByRole('textbox', { name: 'Retries' }), '0.0001')
    await userEvent.tab()
    expect(spy).toHaveBeenLastCalledWith(0.0001)
  })

  it('shows the screen\'s error and marks the box invalid', () => {
    render(<NumberField aria-label="Port" value={70000} onChange={() => {}} errorMessage="Use 1 to 65535" />)
    const box = screen.getByRole('textbox', { name: 'Port' })
    expect(box).toHaveAttribute('aria-invalid', 'true')
    expect(box).toHaveAccessibleDescription('Use 1 to 65535')
  })
})
