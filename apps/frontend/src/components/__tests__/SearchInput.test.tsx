/**
 * SearchInput — clearable affordance.
 *
 * SearchInput is the compact magnifier-prefixed input used by the
 * Tests sidebar, Test Data, Hints, Candidates section, NewSuiteDialog,
 * and SuiteDetail. The clearable behavior is on by default for this
 * component because every consumer is literally a search field.
 */
import { useState } from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'

import { SearchInput } from '../SearchInput'

function Host({ initial = '', onChangeSpy }: { initial?: string; onChangeSpy?: (v: string) => void }) {
  const [v, setV] = useState(initial)
  return (
    <SearchInput
      value={v}
      onChange={(next) => {
        setV(next)
        onChangeSpy?.(next)
      }}
      placeholder="Search…"
    />
  )
}

describe('SearchInput — clearable', () => {
  it('renders the X when non-empty', () => {
    render(<Host initial="abc" />)
    expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument()
  })

  it('does not render the X when empty', () => {
    render(<Host initial="" />)
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
  })

  it('click X → onChange("") + refocuses input', async () => {
    const user = userEvent.setup()
    const spy = vi.fn()
    render(<Host initial="abc" onChangeSpy={spy} />)

    const input = screen.getByPlaceholderText('Search…') as HTMLInputElement
    const btn = screen.getByRole('button', { name: 'Clear' })

    await user.click(btn)

    expect(spy).toHaveBeenCalledWith('')
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(input)
  })

  it('Escape with content clears', () => {
    const spy = vi.fn()
    render(<Host initial="abc" onChangeSpy={spy} />)
    const input = screen.getByPlaceholderText('Search…')

    fireEvent.keyDown(input, { key: 'Escape' })

    expect(spy).toHaveBeenCalledWith('')
  })

  it('Escape with empty value is a no-op (parent modal can still close)', () => {
    const spy = vi.fn()
    render(<Host initial="" onChangeSpy={spy} />)
    const input = screen.getByPlaceholderText('Search…')

    fireEvent.keyDown(input, { key: 'Escape' })

    expect(spy).not.toHaveBeenCalled()
  })

  it('clearable can be opted out', () => {
    render(
      <SearchInput value="something" onChange={() => {}} clearable={false} placeholder="Search…" />,
    )
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
  })
})
