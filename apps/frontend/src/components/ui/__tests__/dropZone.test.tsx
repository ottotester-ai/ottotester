/**
 * DropZone and FileTrigger — dropping and choosing files.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi } from 'vitest'

import { DropZone } from '../dropZone'
import { FileTrigger } from '../fileTrigger'
import { dropFiles } from '@/__tests__/dropFiles'

const csv = () => new File(['a,b'], 'rows.csv', { type: 'text/csv' })

describe('DropZone', () => {
  it('hands the screen the dropped files', async () => {
    const onFiles = vi.fn()
    render(<DropZone aria-label="Drop a CSV" onFiles={onFiles} data-testid="zone">Drop here</DropZone>)
    await dropFiles(screen.getByTestId('zone'), [csv()])
    await waitFor(() => expect(onFiles).toHaveBeenCalled())
    expect(onFiles.mock.calls[0][0].map((f: File) => f.name)).toEqual(['rows.csv'])
  })

  it('takes nothing while disabled', async () => {
    const onFiles = vi.fn()
    render(<DropZone aria-label="Drop a CSV" onFiles={onFiles} disabled data-testid="zone">Drop here</DropZone>)
    await dropFiles(screen.getByTestId('zone'), [csv()])
    await new Promise((r) => setTimeout(r, 20))
    expect(onFiles).not.toHaveBeenCalled()
  })

  it('is a named group, and adds no Tab stop of its own', async () => {
    render(
      <DropZone aria-label="Drop a CSV" onFiles={() => {}}>
        <FileTrigger onFiles={() => {}}>Choose a file</FileTrigger>
      </DropZone>,
    )
    expect(screen.getByRole('group', { name: 'Drop a CSV' })).toBeInTheDocument()
    await userEvent.tab()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Choose a file' }))
  })
})

describe('FileTrigger', () => {
  it('is a focusable button that hands the screen the chosen files', async () => {
    const onFiles = vi.fn()
    render(<FileTrigger accept=".csv,text/csv" onFiles={onFiles}>Choose a file</FileTrigger>)
    const button = screen.getByRole('button', { name: 'Choose a file' })
    await userEvent.tab()
    expect(document.activeElement).toBe(button)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(input.accept).toBe('.csv,text/csv')
    await userEvent.upload(input, csv())
    expect(onFiles.mock.calls[0][0].map((f: File) => f.name)).toEqual(['rows.csv'])
  })

  it('offers several files only when multiple', () => {
    const { unmount } = render(<FileTrigger onFiles={() => {}}>One</FileTrigger>)
    expect((document.querySelector('input[type="file"]') as HTMLInputElement).multiple).toBe(false)
    unmount()
    render(<FileTrigger multiple onFiles={() => {}}>Many</FileTrigger>)
    expect((document.querySelector('input[type="file"]') as HTMLInputElement).multiple).toBe(true)
  })

  it('sets its hover text', () => {
    render(<FileTrigger onFiles={() => {}} title="Replace the file">Replace</FileTrigger>)
    expect(screen.getByRole('button', { name: 'Replace' })).toHaveAttribute('title', 'Replace the file')
  })
})
