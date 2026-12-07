/**
 * TextField — the shared text box. Pins how it is named, how it reports
 * its text, how errors reach a screen reader, and the clear X.
 */
import { useState } from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'

import { TextField } from '../textField'

function Host({ initial = '', clearable, onSpy }: { initial?: string; clearable?: boolean; onSpy?: (v: string) => void }) {
  const [v, setV] = useState(initial)
  return (
    <TextField
      label="Name"
      clearable={clearable}
      value={v}
      onChange={(next) => {
        setV(next)
        onSpy?.(next)
      }}
    />
  )
}

describe('TextField', () => {
  it('is named by its label and hands the screen the text', async () => {
    const spy = vi.fn()
    render(<Host onSpy={spy} />)
    const box = screen.getByRole('textbox', { name: 'Name' })
    await userEvent.type(box, 'ab')
    expect(spy).toHaveBeenLastCalledWith('ab')
    expect(box).toHaveValue('ab')
  })

  it('links the description and the error to the box', () => {
    render(<TextField label="Email" value="x" onChange={() => {}} description="Work address" errorMessage="Not an email" />)
    const box = screen.getByRole('textbox', { name: 'Email' })
    expect(box).toHaveAttribute('aria-invalid', 'true')
    expect(box).toHaveAccessibleDescription(/Work address/)
    expect(box).toHaveAccessibleDescription(/Not an email/)
  })

  it('is not invalid without an error', () => {
    render(<TextField aria-label="Email" value="" onChange={() => {}} />)
    expect(screen.getByRole('textbox', { name: 'Email' })).not.toHaveAttribute('aria-invalid')
  })

  it('passes the box its own attributes', () => {
    render(
      <TextField
        aria-label="Email"
        id="email"
        type="email"
        autoComplete="email"
        placeholder="you@company.com"
        required
        maxLength={40}
        data-testid="email-box"
      />,
    )
    const box = screen.getByTestId('email-box') as HTMLInputElement
    expect(box.id).toBe('email')
    expect(box.type).toBe('email')
    expect(box.required).toBe(true)
    expect(box.maxLength).toBe(40)
    expect(box.placeholder).toBe('you@company.com')
    expect(box.getAttribute('autocomplete')).toBe('email')
  })

  it('shows the browser\'s own message under the box when a form is sent', () => {
    render(
      <form>
        <TextField aria-label="Email" required value="" onChange={() => {}} />
      </form>,
    )
    const box = screen.getByRole('textbox', { name: 'Email' }) as HTMLInputElement
    fireEvent.invalid(box)
    expect(box).toHaveAttribute('aria-invalid', 'true')
    expect(box.getAttribute('aria-describedby')).toBeTruthy()
  })

  it('hands onFocus the input itself, so a screen can select its text', () => {
    // TokenReveal selects the token when its box gets focus.
    let target: EventTarget | null = null
    render(
      <TextField
        readOnly
        aria-label="Token"
        value="abc123"
        onFocus={(e) => {
          target = e.currentTarget
          e.currentTarget.select()
        }}
      />,
    )
    const box = screen.getByRole('textbox', { name: 'Token' }) as HTMLInputElement
    fireEvent.focus(box)
    expect(target).toBe(box)
    expect([box.selectionStart, box.selectionEnd]).toEqual([0, 6])
  })

  it('multiline draws a text area', () => {
    render(<TextField label="Notes" multiline rows={4} value="" onChange={() => {}} />)
    const area = screen.getByRole('textbox', { name: 'Notes' })
    expect(area.tagName).toBe('TEXTAREA')
    expect(area).toHaveAttribute('rows', '4')
  })

  it('draws labelEnd beside the label, outside it', () => {
    render(<TextField label="Password" labelEnd={<a href="/reset">Forgot?</a>} value="" onChange={() => {}} />)
    expect(screen.getByRole('textbox', { name: 'Password' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Forgot?' }).closest('label')).toBeNull()
  })

  describe('clearable', () => {
    it('shows the X only while there is text', () => {
      const { unmount } = render(<Host clearable initial="" />)
      expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
      unmount()
      render(<Host clearable initial="abc" />)
      expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument()
    })

    it('the X clears and keeps focus in the box', async () => {
      const spy = vi.fn()
      render(<Host clearable initial="abc" onSpy={spy} />)
      await userEvent.click(screen.getByRole('button', { name: 'Clear' }))
      expect(spy).toHaveBeenCalledWith('')
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Name' }))
    })

    it('Escape clears a box with text, and goes on from an empty one', () => {
      const outer = vi.fn()
      const spy = vi.fn()
      render(
        <div onKeyDown={outer}>
          <Host clearable initial="abc" onSpy={spy} />
        </div>,
      )
      const box = screen.getByRole('textbox', { name: 'Name' })
      fireEvent.keyDown(box, { key: 'Escape' })
      expect(spy).toHaveBeenCalledWith('')
      expect(outer).not.toHaveBeenCalled()
      fireEvent.keyDown(box, { key: 'Escape' })
      expect(outer).toHaveBeenCalledTimes(1)
    })
  })
})
