/**
 * SearchField — the compact search box with its clear X, used by the
 * Tests sidebar, Hints, the Candidates section, NewSuiteDialog,
 * CopyTestsDialog and SuiteDetail.
 */
import { useState } from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'

import { SearchField } from '../searchField'

function Host({ initial = '', onChangeSpy }: { initial?: string; onChangeSpy?: (v: string) => void }) {
  const [v, setV] = useState(initial)
  return (
    <SearchField
      value={v}
      onChange={(next) => {
        setV(next)
        onChangeSpy?.(next)
      }}
      placeholder="Search…"
    />
  )
}

describe('SearchField', () => {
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

  it('is named by its placeholder when it has no label', () => {
    render(<Host />)
    expect(screen.getByRole('searchbox', { name: 'Search…' })).toBeInTheDocument()
  })

  it('takes a visible label as its name', () => {
    render(<SearchField label="Find a test" value="" onChange={() => {}} />)
    expect(screen.getByRole('searchbox', { name: 'Find a test' })).toBeInTheDocument()
  })

  it('Enter calls onSubmit with the text', () => {
    const onSubmit = vi.fn()
    render(<SearchField value="login" onChange={() => {}} onSubmit={onSubmit} />)
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledWith('login')
  })
})
