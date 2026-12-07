/**
 * Input — `clearable` prop.
 *
 * Covers the behavior contract the issue spelled out:
 *   - X renders only when `clearable` AND value is non-empty
 *   - Click X → onChange('') + input refocused
 *   - Escape (with content) clears
 *   - Enter / Space on the focused X clears
 *   - The non-clearable code path is bit-for-bit unchanged: no wrapper
 *     div, no extra DOM, so existing call sites stay byte-identical
 *
 * We test the primitive against a tiny stateful host component so the
 * value lifecycle is realistic — the Input is controlled, the host
 * holds the state, the test asserts the host's state via the rendered
 * value.
 */
import { useState } from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'

import { Input } from '../input'

function Host({
  clearable,
  initial = '',
  onChangeSpy,
}: {
  clearable?: boolean
  initial?: string
  onChangeSpy?: (v: string) => void
}) {
  const [value, setValue] = useState(initial)
  return (
    <Input
      data-testid="input"
      clearable={clearable}
      value={value}
      onChange={(e) => {
        setValue(e.target.value)
        onChangeSpy?.(e.target.value)
      }}
    />
  )
}

describe('Input — clearable', () => {
  it('renders the X button when clearable + non-empty value', () => {
    render(<Host clearable initial="hello" />)
    expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument()
  })

  it('does NOT render the X button when clearable + empty value', () => {
    render(<Host clearable initial="" />)
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
  })

  it('never renders the X button when clearable is omitted (default)', () => {
    render(<Host initial="hello" />)
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
  })

  it('clicking the X clears the value and refocuses the input', async () => {
    const user = userEvent.setup()
    const spy = vi.fn()
    render(<Host clearable initial="hello" onChangeSpy={spy} />)

    const input = screen.getByTestId('input') as HTMLInputElement
    const clearBtn = screen.getByRole('button', { name: 'Clear' })

    await user.click(clearBtn)

    expect(spy).toHaveBeenCalledWith('')
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(input)
  })

  it('Escape inside the input clears when there is content', () => {
    const spy = vi.fn()
    render(<Host clearable initial="hello" onChangeSpy={spy} />)
    const input = screen.getByTestId('input') as HTMLInputElement

    fireEvent.keyDown(input, { key: 'Escape' })

    expect(spy).toHaveBeenCalledWith('')
    expect(input.value).toBe('')
  })

  it('Escape with empty value does NOT call onChange (so a parent modal can close)', () => {
    const spy = vi.fn()
    render(<Host clearable initial="" onChangeSpy={spy} />)
    const input = screen.getByTestId('input') as HTMLInputElement

    fireEvent.keyDown(input, { key: 'Escape' })

    expect(spy).not.toHaveBeenCalled()
  })

  it('Enter on the focused X clears', () => {
    const spy = vi.fn()
    render(<Host clearable initial="hello" onChangeSpy={spy} />)
    const clearBtn = screen.getByRole('button', { name: 'Clear' })

    act(() => clearBtn.focus())
    // A React Aria button presses when the key comes back up.
    fireEvent.keyDown(clearBtn, { key: 'Enter' })
    fireEvent.keyUp(clearBtn, { key: 'Enter' })

    expect(spy).toHaveBeenCalledWith('')
  })

  it('Space on the focused X clears', () => {
    const spy = vi.fn()
    render(<Host clearable initial="hello" onChangeSpy={spy} />)
    const clearBtn = screen.getByRole('button', { name: 'Clear' })

    act(() => clearBtn.focus())
    fireEvent.keyDown(clearBtn, { key: ' ' })
    fireEvent.keyUp(clearBtn, { key: ' ' })

    expect(spy).toHaveBeenCalledWith('')
  })

  it('non-clearable Input does not wrap in a div (DOM-shape regression guard)', () => {
    // Render two siblings — the bare <input> case and the clearable
    // case — and confirm the bare case mounts a top-level <input>
    // while the clearable case mounts a top-level <div>. This is the
    // "existing call sites are bit-for-bit unchanged" guarantee.
    const { container, rerender } = render(<Host initial="anything" />)
    expect(container.firstChild?.nodeName).toBe('INPUT')

    rerender(<Host clearable initial="anything" />)
    expect(container.firstChild?.nodeName).toBe('DIV')
  })

  it("user's onKeyDown still fires for non-Escape keys when clearable", () => {
    const onKeyDown = vi.fn()
    function H() {
      const [v, setV] = useState('hi')
      return (
        <Input
          data-testid="input"
          clearable
          value={v}
          onChange={(e) => setV(e.target.value)}
          onKeyDown={onKeyDown}
        />
      )
    }
    render(<H />)
    const input = screen.getByTestId('input') as HTMLInputElement
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onKeyDown).toHaveBeenCalled()
  })
})
