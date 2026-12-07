/**
 * `Chip`, the one place the Tests page's chips get their look. It picks
 * its element from what it does: a button with `onPress`, a link with
 * `href`, and a tag nobody presses otherwise.
 */
import { createRef } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { describe, it, expect, vi } from 'vitest'
import { Chip } from '../chip'

const CHIP_CLASSES =
  'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted whitespace-nowrap'

describe('Chip', () => {
  it('is a tag, not a button, when nothing presses it', () => {
    render(<Chip className="extra">Proposed</Chip>)
    const tag = screen.getByText('Proposed')
    expect(tag.tagName).toBe('SPAN')
    expect(screen.queryByRole('button')).toBeNull()
    expect(tag).toHaveClass(...CHIP_CLASSES.split(' '), 'extra')
  })

  it('is a button with onPress, pressed by mouse or keyboard, never submitting a form', async () => {
    const user = userEvent.setup()
    const onPress = vi.fn()
    const onSubmit = vi.fn((e: Event) => e.preventDefault())
    render(
      <form onSubmit={(e) => onSubmit(e.nativeEvent)}>
        <Chip onPress={onPress}>Needs</Chip>
      </form>,
    )
    const chip = screen.getByRole('button', { name: 'Needs' })
    expect(chip).toHaveAttribute('type', 'button')
    await user.click(chip)
    chip.focus()
    await user.keyboard('{Enter}')
    expect(onPress).toHaveBeenCalledTimes(2)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it("hands its button to the caller's ref, and sets its hover text", () => {
    const ref = createRef<HTMLElement>()
    render(<Chip ref={ref} onPress={() => {}} title="Open the suites">Suites</Chip>)
    const chip = screen.getByRole('button', { name: 'Suites' })
    expect(ref.current).toBe(chip)
    expect(chip).toHaveAttribute('title', 'Open the suites')
  })

  it('is a link with href, and moves through the router without a page load', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/tests']}>
        <Routes>
          <Route path="/tests" element={<Chip href="/data?test=t1">Test Data</Chip>} />
          <Route path="/data" element={<p>The data page</p>} />
        </Routes>
      </MemoryRouter>,
    )
    const link = screen.getByRole('link', { name: 'Test Data' })
    expect(link).toHaveAttribute('href', '/data?test=t1')
    await user.click(link)
    expect(screen.getByText('The data page')).toBeInTheDocument()
  })
})
