/**
 * The run summary's Issues tile jumps to the Issues card. It is a real
 * button with the card's look; the other tiles are plain cards.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SummaryRow } from '../RunDetail'

const current = { totalTests: 5, passed: 4, failed: 1, durationMs: 60000 } as never
const issues = {
  console: { errors: 2, warns: 1, pageErrors: 0 },
  network: { count: 3 },
} as never

describe('SummaryRow — the Issues tile', () => {
  it('is a button: a click or Enter jumps to the Issues card', async () => {
    const user = userEvent.setup()
    const onIssuesClick = vi.fn()
    render(
      <SummaryRow current={current} prior={null} runMeta={null} wp={(p) => p} runIssuesSummary={issues} onIssuesClick={onIssuesClick} />,
    )
    const tile = screen.getByRole('button', { name: /Issues/ })
    expect(tile).toHaveAttribute('title', 'View issues')
    await user.click(tile)
    tile.focus()
    await user.keyboard('{Enter}')
    expect(onIssuesClick).toHaveBeenCalledTimes(2)
    // The other tiles are not buttons.
    expect(screen.getAllByRole('button')).toHaveLength(1)
  })
})
