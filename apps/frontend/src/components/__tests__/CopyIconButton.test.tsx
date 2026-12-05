/**
 * CopyIconButton — smoke coverage. Pins:
 *   - copy fires `navigator.clipboard.writeText` with the value
 *   - icon swaps to Check after click; reverts after the timeout
 *   - empty `value` renders nothing
 *   - clipboard failure keeps the button in un-copied state
 *   - icon-only is the default (no visible text)
 *   - `label` prop renders icon + visible "Copy" / "Copied" text
 *   - `onCopied` fires after a successful clipboard write
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react'

import { CopyIconButton } from '../CopyIconButton'

const writeText = vi.fn<(s: string) => Promise<void>>()

beforeEach(() => {
  vi.useFakeTimers()
  writeText.mockReset().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  })
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe('CopyIconButton', () => {
  it('copies the value to the clipboard on click', async () => {
    render(<CopyIconButton value="abc-123" />)
    const btn = screen.getByRole('button', { name: /^Copy$/ })
    fireEvent.click(btn)
    // Flush the microtask the click handler awaits before setState.
    await act(async () => {})
    expect(writeText).toHaveBeenCalledWith('abc-123')
  })

  it('swaps the affordance to "Copied!" after a successful copy, then reverts', async () => {
    render(<CopyIconButton value="abc-123" />)
    fireEvent.click(screen.getByRole('button'))
    await act(async () => {})
    expect(screen.getByRole('button', { name: /^Copied!$/ })).toBeInTheDocument()
    act(() => {
      vi.advanceTimersByTime(1500)
    })
    expect(screen.getByRole('button', { name: /^Copy$/ })).toBeInTheDocument()
  })

  it('uses the custom title when provided, but the copied state still says "Copied!"', async () => {
    render(<CopyIconButton value="abc-123" title="Copy run id" />)
    expect(screen.getByRole('button', { name: /^Copy run id$/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button'))
    await act(async () => {})
    expect(screen.getByRole('button', { name: /^Copied!$/ })).toBeInTheDocument()
  })

  it('renders nothing when value is empty (no orphaned copy button)', () => {
    const { container } = render(<CopyIconButton value="" />)
    expect(container.firstChild).toBeNull()
  })

  it('stays in the un-copied state when clipboard write fails (no false "Copied!")', async () => {
    writeText.mockRejectedValueOnce(new Error('insecure context'))
    render(<CopyIconButton value="abc-123" />)
    fireEvent.click(screen.getByRole('button'))
    await act(async () => {})
    // The button should NOT have flipped to "Copied!" — operator
    // notices the missing feedback and falls back to manual selection.
    expect(screen.getByRole('button', { name: /^Copy$/ })).toBeInTheDocument()
  })

  it('renders icon-only by default (no visible text label)', () => {
    render(<CopyIconButton value="abc-123" />)
    // The button has no visible text content — only the icon. The
    // accessible name lives on aria-label/title, not as rendered text.
    const btn = screen.getByRole('button')
    expect(btn.textContent ?? '').toBe('')
  })

  it('renders icon + visible label when `label` prop is set, and swaps to "Copied" on click', async () => {
    render(<CopyIconButton value="snippet-yaml" label="Copy" />)
    const btn = screen.getByRole('button')
    expect(btn).toHaveTextContent('Copy')
    fireEvent.click(btn)
    await act(async () => {})
    expect(screen.getByRole('button')).toHaveTextContent('Copied')
    act(() => {
      vi.advanceTimersByTime(1500)
    })
    expect(screen.getByRole('button')).toHaveTextContent('Copy')
  })

  it('fires `onCopied` after a successful clipboard write but not on failure', async () => {
    const onCopied = vi.fn()
    render(<CopyIconButton value="abc-123" onCopied={onCopied} />)
    fireEvent.click(screen.getByRole('button'))
    await act(async () => {})
    expect(onCopied).toHaveBeenCalledTimes(1)

    onCopied.mockReset()
    writeText.mockRejectedValueOnce(new Error('insecure context'))
    cleanup()
    render(<CopyIconButton value="abc-123" onCopied={onCopied} />)
    fireEvent.click(screen.getByRole('button'))
    await act(async () => {})
    expect(onCopied).not.toHaveBeenCalled()
  })

  it('forwards `testId` as `data-testid` on the rendered button', () => {
    render(<CopyIconButton value="abc-123" testId="my-copy-button" />)
    expect(screen.getByTestId('my-copy-button')).toBeInTheDocument()
  })
})
