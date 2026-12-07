/**
 * A bound test's row opens it on a click, and so does the Open button in
 * it. The button's press stays with the button, so it opens the test once,
 * not once for the button and again for the row.
 */
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'

import { BoundTestRow } from '../TestDataBoundTestsPanel'

const binding = {
  _id: 'b-1',
  scriptId: 's-1',
  scriptName: 'Search patents',
  setId: 'set-1',
  fieldMappings: { query: 'term' },
  consumption: 'reusable',
  updatedAt: '2026-12-01T00:00:00.000Z',
} as never

function renderRow(onOpen: () => void) {
  render(
    <table>
      <tbody>
        <BoundTestRow binding={binding} onOpen={onOpen} />
      </tbody>
    </table>,
  )
}

describe('BoundTestRow', () => {
  it('opens the test once when its Open button is pressed', async () => {
    const user = userEvent.setup()
    const onOpen = vi.fn()
    renderRow(onOpen)
    await user.click(screen.getByRole('button', { name: 'Open this test' }))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('opens the test on a click anywhere else in the row', async () => {
    const user = userEvent.setup()
    const onOpen = vi.fn()
    renderRow(onOpen)
    await user.click(screen.getByText('Search patents'))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })
})
