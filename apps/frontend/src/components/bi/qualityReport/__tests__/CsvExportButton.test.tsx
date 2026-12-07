/**
 * The CSV export menu: choosing a download from the keyboard leaves focus
 * on the button while it runs, and the choices wait until it is done.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { CsvExportButton } from '../CsvExportButton'

describe('CsvExportButton', () => {
  it('keeps focus on its button while a download runs, and disables the choices meanwhile', async () => {
    const user = userEvent.setup()
    // A download that hasn't finished yet.
    const fetchCsv = vi.fn(() => new Promise<Blob>(() => {}))
    render(<CsvExportButton fetchCsv={fetchCsv} filenameBase="heal" scoresDescription="Scores" fullDescription="Everything" />)
    const button = screen.getByRole('button', { name: 'CSV' })
    button.focus()
    await user.keyboard('{Enter}')
    await screen.findByRole('menu')
    await user.keyboard('{Enter}')
    expect(fetchCsv).toHaveBeenCalledWith('scores')
    const exporting = await screen.findByRole('button', { name: 'Exporting…' })
    expect(exporting).toBe(button)
    expect(exporting).toBeEnabled()
    await waitFor(() => expect(exporting).toHaveFocus())
    // Opened again while it runs: both choices wait.
    await user.keyboard('{Enter}')
    const items = await screen.findAllByRole('menuitem')
    expect(items.map((i) => i.getAttribute('aria-disabled'))).toEqual(['true', 'true'])
  })
})
