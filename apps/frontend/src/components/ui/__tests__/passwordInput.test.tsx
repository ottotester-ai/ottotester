/**
 * PasswordInput — the shared password field with a reveal toggle.
 * Every password input in the app (sign-in, sign-up, reset,
 * change-password) is this component, so its contract is pinned here.
 */
import * as React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'

import { PasswordInput } from '../passwordInput'

describe('PasswordInput', () => {
  it('renders masked by default and reveals on toggle', () => {
    render(<PasswordInput aria-label="Password" />)
    const input = screen.getByLabelText('Password') as HTMLInputElement
    expect(input.type).toBe('password')

    const toggle = screen.getByRole('button', { name: 'Show password' })
    expect(toggle.getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(toggle)
    expect(input.type).toBe('text')
    // Same button now offers to hide; pressed state flipped.
    const hide = screen.getByRole('button', { name: 'Hide password' })
    expect(hide.getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(hide)
    expect(input.type).toBe('password')
  })

  it('uses revealLabel in the toggle aria-label so multiple fields are distinguishable', () => {
    render(<PasswordInput aria-label="New password" revealLabel="new password" />)
    expect(screen.getByRole('button', { name: 'Show new password' })).toBeInTheDocument()
  })

  it('forwards standard input props to the underlying field', () => {
    const onChange = vi.fn()
    render(
      <PasswordInput
        aria-label="Password"
        id="pw"
        value=""
        onChange={onChange}
        required
        minLength={8}
        autoComplete="new-password"
      />,
    )
    const input = screen.getByLabelText('Password') as HTMLInputElement
    expect(input.id).toBe('pw')
    expect(input.required).toBe(true)
    expect(input.minLength).toBe(8)
    expect(input.getAttribute('autocomplete')).toBe('new-password')
    fireEvent.change(input, { target: { value: 'secret' } })
    expect(onChange).toHaveBeenCalledWith('secret')
  })

  it('disables the reveal toggle when the input is disabled', () => {
    render(<PasswordInput aria-label="Password" disabled />)
    expect(screen.getByLabelText('Password')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Show password' })).toBeDisabled()
  })

  it('mirrors the aria-label as a native tooltip on the toggle', () => {
    render(<PasswordInput aria-label="Password" />)
    const toggle = screen.getByRole('button', { name: 'Show password' })
    expect(toggle.getAttribute('title')).toBe('Show password')
    fireEvent.click(toggle)
    expect(screen.getByRole('button', { name: 'Hide password' }).getAttribute('title')).toBe('Hide password')
  })

  it('toggles from the keyboard: Tab to the button, then Enter', async () => {
    const user = userEvent.setup()
    render(<PasswordInput aria-label="Password" />)
    const input = screen.getByLabelText('Password') as HTMLInputElement
    await user.click(input)
    await user.tab()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Show password' }))
    await user.keyboard('{Enter}')
    expect(input.type).toBe('text')
    await user.keyboard(' ')
    expect(input.type).toBe('password')
  })

  it('takes a visible label and a label-row link', () => {
    render(<PasswordInput label="Password" labelEnd={<a href="/reset">Forgot?</a>} value="" onChange={() => {}} />)
    expect(screen.getByLabelText('Password')).toHaveAttribute('type', 'password')
    expect(screen.getByRole('link', { name: 'Forgot?' })).toBeInTheDocument()
  })

  describe('reMaskOnBlur', () => {
    it('off by default — revealed value stays revealed after blur', () => {
      render(
        <>
          <PasswordInput aria-label="Password" />
          <button type="button">other</button>
        </>,
      )
      const input = screen.getByLabelText('Password') as HTMLInputElement
      fireEvent.click(screen.getByRole('button', { name: 'Show password' }))
      expect(input.type).toBe('text')
      // Focus moves to an unrelated element; existing callers (Login,
      // Signup) keep the value visible — no behavior change.
      fireEvent.blur(input, { relatedTarget: screen.getByRole('button', { name: 'other' }) })
      expect(input.type).toBe('text')
    })

    it('re-masks when focus moves to an unrelated element', () => {
      render(
        <>
          <PasswordInput aria-label="Password" reMaskOnBlur />
          <button type="button">other</button>
        </>,
      )
      const input = screen.getByLabelText('Password') as HTMLInputElement
      fireEvent.click(screen.getByRole('button', { name: 'Show password' }))
      expect(input.type).toBe('text')
      fireEvent.blur(input, { relatedTarget: screen.getByRole('button', { name: 'other' }) })
      expect(input.type).toBe('password')
      expect(screen.getByRole('button', { name: 'Show password' })).toBeInTheDocument()
    })

    it('does NOT re-mask when focus moves between the input and its own toggle', () => {
      render(<PasswordInput aria-label="Password" reMaskOnBlur />)
      const input = screen.getByLabelText('Password') as HTMLInputElement
      const toggle = screen.getByRole('button', { name: 'Show password' })
      fireEvent.click(toggle)
      expect(input.type).toBe('text')
      // Clicking the toggle itself blurs the input with the toggle as
      // relatedTarget. The operator is still working with this field.
      fireEvent.blur(input, { relatedTarget: toggle })
      expect(input.type).toBe('text')
    })

    it('re-masks when the toggle loses focus to an unrelated element', () => {
      // Sequence: click eye to reveal, then tab away. The toggle's
      // own blur is the one that fires; the input had already blurred
      // when the toggle was clicked. Without this branch the password
      // would stay visible after the operator tabbed on.
      render(
        <>
          <PasswordInput aria-label="Password" reMaskOnBlur />
          <button type="button">other</button>
        </>,
      )
      const input = screen.getByLabelText('Password') as HTMLInputElement
      const toggle = screen.getByRole('button', { name: 'Show password' })
      fireEvent.click(toggle)
      expect(input.type).toBe('text')
      const revealedToggle = screen.getByRole('button', { name: 'Hide password' })
      fireEvent.blur(revealedToggle, { relatedTarget: screen.getByRole('button', { name: 'other' }) })
      expect(input.type).toBe('password')
    })

    it('re-masks when focus moves to a link in its own help text', () => {
      render(
        <PasswordInput
          aria-label="Password"
          reMaskOnBlur
          description={<a href="/help">How to make one</a>}
        />,
      )
      const input = screen.getByLabelText('Password') as HTMLInputElement
      fireEvent.click(screen.getByRole('button', { name: 'Show password' }))
      expect(input.type).toBe('text')
      fireEvent.blur(input, { relatedTarget: screen.getByRole('link', { name: 'How to make one' }) })
      expect(input.type).toBe('password')
    })

    it('forwards a caller-supplied onBlur even when re-masking fires', () => {
      const onBlur = vi.fn()
      render(
        <>
          <PasswordInput aria-label="Password" reMaskOnBlur onBlur={onBlur} />
          <button type="button">other</button>
        </>,
      )
      fireEvent.click(screen.getByRole('button', { name: 'Show password' }))
      fireEvent.blur(screen.getByLabelText('Password'), {
        relatedTarget: screen.getByRole('button', { name: 'other' }),
      })
      expect(onBlur).toHaveBeenCalledTimes(1)
    })

    it('preserves the typed value across reveal-then-blur (toggle is purely visual)', () => {
      // Form-submit invariant: the reveal toggle doesn't change form
      // state. The value typed under masked rendering survives the
      // reveal AND the re-mask, end-to-end.
      function Wrapper() {
        const [v, setV] = React.useState('')
        return (
          <>
            <PasswordInput
              aria-label="Password"
              reMaskOnBlur
              value={v}
              onChange={setV}
            />
            <button type="button">other</button>
            <output data-testid="echo">{v}</output>
          </>
        )
      }
      render(<Wrapper />)
      const input = screen.getByLabelText('Password') as HTMLInputElement
      fireEvent.change(input, { target: { value: 'hunter2!@#' } })
      fireEvent.click(screen.getByRole('button', { name: 'Show password' }))
      expect(input.type).toBe('text')
      expect(input.value).toBe('hunter2!@#')
      fireEvent.blur(input, { relatedTarget: screen.getByRole('button', { name: 'other' }) })
      expect(input.type).toBe('password')
      expect(input.value).toBe('hunter2!@#')
      expect(screen.getByTestId('echo').textContent).toBe('hunter2!@#')
    })
  })
})
