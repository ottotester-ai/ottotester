/**
 * Sparkline — last-12-runs strip with optional click-to-drill.
 *
 * Covers:
 *   - cells render with the right aria-label / count
 *   - non-interactive mode: no role="button" cells
 *   - interactive mode (runIds + onCellSelect): each real cell is a
 *     focusable button; padding cells are NOT
 *   - clicking a cell calls onCellSelect with that cell's runId +
 *     the click event (so the caller can stopPropagation / navigate)
 *   - keyboard (Enter, Space) also activates the handler
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { Sparkline } = await import('../components/Sparkline.js')

describe('Sparkline', () => {
  it('renders without buttons when onCellSelect is not provided', () => {
    render(<Sparkline outcomes={['pass', 'fail', 'pass']} />)
    expect(screen.queryAllByRole('button')).toHaveLength(0)
  })

  it('renders a button per real cell when runIds + onCellSelect are provided', () => {
    // 3 outcomes + 3 runIds → 9 leading null pads + 3 interactive cells
    render(
      <Sparkline
        outcomes={['pass', 'fail', 'skip']}
        runIds={['r1', 'r2', 'r3']}
        onCellSelect={() => {}}
      />,
    )
    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(3)
    // Padding slots (first 9) are NOT focusable buttons.
  })

  it('invokes onCellSelect with the runId when a cell is clicked', async () => {
    const select = vi.fn()
    render(
      <Sparkline
        outcomes={['pass', 'fail', 'skip']}
        runIds={['run-pass', 'run-fail', 'run-skip']}
        onCellSelect={select}
      />,
    )
    // Buttons are in newest-last order; the last interactive button
    // corresponds to runIds[runIds.length - 1] = 'run-skip'.
    const buttons = screen.getAllByRole('button')
    await userEvent.click(buttons[buttons.length - 1]!)
    expect(select).toHaveBeenCalledTimes(1)
    expect(select).toHaveBeenCalledWith('run-skip', expect.anything())
  })

  it('skipped cells are clickable (real run, just no result for this test)', async () => {
    const select = vi.fn()
    render(
      <Sparkline
        outcomes={['skip']}
        runIds={['run-skip-only']}
        onCellSelect={select}
      />,
    )
    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(1)
    await userEvent.click(buttons[0]!)
    expect(select).toHaveBeenCalledWith('run-skip-only', expect.anything())
  })

  it('activates on Enter and Space keypress', async () => {
    const select = vi.fn()
    render(
      <Sparkline
        outcomes={['pass']}
        runIds={['r-keyed']}
        onCellSelect={select}
      />,
    )
    const btn = screen.getByRole('button')
    btn.focus()
    await userEvent.keyboard('{Enter}')
    await userEvent.keyboard(' ')
    expect(select).toHaveBeenCalledTimes(2)
    expect(select.mock.calls[0]?.[0]).toBe('r-keyed')
    expect(select.mock.calls[1]?.[0]).toBe('r-keyed')
  })

  it('omits buttons when onCellSelect is missing even if runIds are passed', () => {
    // Defensive — both props need to be set for the interactive UI.
    render(<Sparkline outcomes={['pass']} runIds={['r1']} />)
    expect(screen.queryAllByRole('button')).toHaveLength(0)
  })
})
