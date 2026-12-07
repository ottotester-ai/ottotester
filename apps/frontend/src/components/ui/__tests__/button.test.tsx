/**
 * `Button` on React Aria: what a press does, what a link does, and the
 * props every screen leans on.
 */
import { createRef } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { describe, it, expect, vi } from 'vitest'
import { Button } from '../button'

describe('Button', () => {
  it('runs onPress by mouse, Enter and Space', async () => {
    const user = userEvent.setup()
    const onPress = vi.fn()
    // type="button": jsdom also fires a click for Space on a submit button,
    // which Chromium doesn't (checked there: one press per key).
    render(<Button type="button" onPress={onPress}>Save</Button>)
    const button = screen.getByRole('button', { name: 'Save' })
    await user.click(button)
    button.focus()
    await user.keyboard('{Enter}')
    await user.keyboard(' ')
    expect(onPress).toHaveBeenCalledTimes(3)
  })

  it('still runs onClick while the screens move to onPress', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(<Button onClick={onClick}>Save</Button>)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("keeps a press to itself: a clickable row around it doesn't hear it", async () => {
    const user = userEvent.setup()
    const onRow = vi.fn()
    const onPress = vi.fn()
    render(
      <table>
        <tbody>
          <tr onClick={onRow}>
            <td>Row</td>
            <td><Button onPress={onPress}>Open</Button></td>
          </tr>
        </tbody>
      </table>,
    )
    await user.click(screen.getByRole('button', { name: 'Open' }))
    expect(onPress).toHaveBeenCalledTimes(1)
    expect(onRow).not.toHaveBeenCalled()
  })

  it('submits its form unless its type says otherwise, as the browser\'s button did', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn((e: Event) => e.preventDefault())
    render(
      <form onSubmit={(e) => onSubmit(e.nativeEvent)}>
        <Button>Send</Button>
        <Button type="button">Cancel</Button>
      </form>,
    )
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onSubmit).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it("can't be pressed or focused when disabled", async () => {
    const user = userEvent.setup()
    const onPress = vi.fn()
    render(<Button disabled onPress={onPress}>Save</Button>)
    const button = screen.getByRole('button', { name: 'Save' })
    expect(button).toBeDisabled()
    await user.click(button)
    expect(onPress).not.toHaveBeenCalled()
  })

  it("sets its hover text, hands the caller's ref the button, and keeps its look", () => {
    const ref = createRef<HTMLButtonElement>()
    render(<Button ref={ref} title="Save the draft" variant="outline" size="sm" className="extra">Save</Button>)
    const button = screen.getByRole('button', { name: 'Save' })
    expect(ref.current).toBe(button)
    expect(button).toHaveAttribute('title', 'Save the draft')
    expect(button).toHaveClass('border', 'h-8', 'extra')
  })

  it('draws nothing of its own with variant="bare"', () => {
    render(<Button variant="bare" className="underline">Open</Button>)
    const button = screen.getByRole('button', { name: 'Open' })
    expect(button).toHaveClass('underline')
    expect(button).not.toHaveClass('h-9')
    expect(button).not.toHaveClass('bg-primary')
  })

  it('is a link with href, moving through the router without a page load', async () => {
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/error']}>
        <Routes>
          <Route path="/error" element={<Button id="back" href="/auth/login" title="Sign in again">Back to sign in</Button>} />
          <Route path="/auth/login" element={<p>The sign-in page</p>} />
        </Routes>
      </MemoryRouter>,
    )
    const link = screen.getByRole('link', { name: 'Back to sign in' })
    expect(link).toHaveAttribute('href', '/auth/login')
    expect(link).toHaveAttribute('title', 'Sign in again')
    expect(link).toHaveAttribute('id', 'back')
    await user.click(link)
    expect(screen.getByText('The sign-in page')).toBeInTheDocument()
  })

  it("leaves a link that isn't an app path to the browser, even inside a router", () => {
    render(
      <MemoryRouter>
        <Button href="cursor://anysphere.cursor-deeplink/mcp/install?name=x">Add to Cursor</Button>
        <Button href="vscode:mcp/install?x">Add to VS Code</Button>
        <Button href="https://example.com/docs">Docs</Button>
      </MemoryRouter>,
    )
    expect(screen.getByRole('link', { name: 'Add to Cursor' })).toHaveAttribute('href', 'cursor://anysphere.cursor-deeplink/mcp/install?name=x')
    expect(screen.getByRole('link', { name: 'Add to VS Code' })).toHaveAttribute('href', 'vscode:mcp/install?x')
    expect(screen.getByRole('link', { name: 'Docs' })).toHaveAttribute('href', 'https://example.com/docs')
  })

  it("hands the caller's ref the link it draws, and passes its other props on", () => {
    const ref = createRef<HTMLElement>()
    render(
      <MemoryRouter>
        <span id="label">Prior run</span>
        <Button ref={ref} href="/runs/1" aria-labelledby="label" aria-current="page">←</Button>
      </MemoryRouter>,
    )
    const link = screen.getByRole('link', { name: 'Prior run' })
    expect(ref.current).toBe(link)
    expect(link).toHaveAttribute('aria-current', 'page')
  })
})
