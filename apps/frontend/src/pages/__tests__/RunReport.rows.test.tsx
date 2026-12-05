/**
 * The detailed results page's data row picker. A run that used every row
 * of its Set keeps one report per row (`run.rowReports`); the picker
 * loads the picked row's report, row 1 first, and marks the rows with
 * failures. Every other run shows no picker.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useNavigate } from 'react-router-dom'

const hooks = vi.hoisted(() => ({
  run: { data: null as unknown, isLoading: false },
}))
vi.mock('../dashboard/hooks/useTestRun', () => ({ useTestRun: () => hooks.run }))
vi.mock('../dashboard/hooks/useTestSuite', () => ({ useTestSuite: () => ({ data: null, isLoading: false }) }))
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => 'UTC' }))
vi.mock('@/components/DownloadPdfButton', () => ({ DownloadPdfButton: () => null }))
vi.mock('@/components/EmailPdfButton', () => ({ EmailPdfButton: () => null }))

const { default: RunReport } = await import('../RunReport.js')

const run = (over: Record<string, unknown> = {}) => ({
  _id: 'run-1', status: 'failed', runType: 'replay', createdAt: '2026-11-12T09:00:00.000Z', ...over,
})

function renderPage() {
  render(
    <MemoryRouter initialEntries={['/workspaces/ws-1/runs/run-1/report']}>
      <Routes>
        <Route path="/workspaces/:workspaceId/runs/:runId/report" element={<RunReport />} />
      </Routes>
    </MemoryRouter>,
  )
}
/** Opens run 2's report in the same page, as a link elsewhere in the app does. */
function OpenRun2() {
  const navigate = useNavigate()
  return <button type="button" onClick={() => navigate('/workspaces/ws-1/runs/run-2/report')}>Open run 2</button>
}
const frame = () => screen.getByTitle('Playwright HTML report') as HTMLIFrameElement
const rowButton = (n: number) => screen.getByRole('button', { name: new RegExp(`^Row ${n}(,|$)`) })

beforeEach(() => {
  hooks.run = { data: null, isLoading: false }
})

describe('the data row picker', () => {
  it("lists each row, marks the rows with failures, and opens row 1's report first", () => {
    hooks.run = { data: run({ rowReports: [{ row: 1, failed: 0 }, { row: 2, failed: 1 }, { row: 3, failed: 1 }] }), isLoading: false }
    renderPage()

    expect(screen.getByRole('group', { name: 'Data row' })).toBeInTheDocument()
    expect(rowButton(1)).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Row 1' })).toBe(rowButton(1))
    expect(screen.getByRole('button', { name: 'Row 2, 1 failed' })).toBe(rowButton(2))
    expect(screen.getByRole('button', { name: 'Row 3, 1 failed' })).toBe(rowButton(3))
    expect(screen.getAllByText('1 failed')).toHaveLength(2)
    expect(frame().src).toContain('/api/runs/run-1/report/index.html')
  })

  it("loads the picked row's own report", () => {
    hooks.run = { data: run({ rowReports: [{ row: 1, failed: 0 }, { row: 2, failed: 1 }, { row: 3, failed: 1 }] }), isLoading: false }
    renderPage()

    fireEvent.click(rowButton(2))
    expect(rowButton(2)).toHaveAttribute('aria-pressed', 'true')
    expect(rowButton(1)).toHaveAttribute('aria-pressed', 'false')
    expect(frame().src).toContain('/api/runs/run-1/rows/2/report/index.html')

    fireEvent.click(rowButton(1))
    expect(frame().src).toContain('/api/runs/run-1/report/index.html')
  })

  it("opens another run at row 1, even after a later row was picked on the last one", () => {
    hooks.run = { data: run({ rowReports: [{ row: 1, failed: 0 }, { row: 2, failed: 1 }, { row: 3, failed: 1 }] }), isLoading: false }
    render(
      <MemoryRouter initialEntries={['/workspaces/ws-1/runs/run-1/report']}>
        <OpenRun2 />
        <Routes>
          <Route path="/workspaces/:workspaceId/runs/:runId/report" element={<RunReport />} />
        </Routes>
      </MemoryRouter>,
    )
    fireEvent.click(rowButton(3))
    expect(frame().src).toContain('/api/runs/run-1/rows/3/report/index.html')

    hooks.run = { data: run({ _id: 'run-2', rowReports: [{ row: 1, failed: 0 }, { row: 2, failed: 0 }] }), isLoading: false }
    fireEvent.click(screen.getByRole('button', { name: 'Open run 2' }))
    expect(frame().src).toContain('/api/runs/run-2/report/index.html')
    expect(rowButton(1)).toHaveAttribute('aria-pressed', 'true')
  })

  it('shows no picker on a run without rows, and the one report as today', () => {
    hooks.run = { data: run(), isLoading: false }
    renderPage()
    expect(screen.queryByRole('group', { name: 'Data row' })).not.toBeInTheDocument()
    expect(frame().src).toContain('/api/runs/run-1/report/index.html')
  })

  it('shows no picker for a single row', () => {
    hooks.run = { data: run({ rowReports: [{ row: 1, failed: 1 }] }), isLoading: false }
    renderPage()
    expect(screen.queryByRole('group', { name: 'Data row' })).not.toBeInTheDocument()
  })
})
