/**
 * HistoryPanel — version-history side panel for the unified Tests page.
 *
 * Covers:
 *   - rows render with message + phase pill + current marker
 *   - first entry is treated as 'current'
 *   - filter chip click hides non-matching rows
 *   - 'Manual' chip matches both manual + manual-anon phases
 *   - row click fires onSelect with the full sha
 *   - clicking the same row again clears (toggle off)
 *   - empty-history state renders a message
 *   - error state renders an alert
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/lib/api', () => ({
  testCasesAPI: {
    getHistory: vi.fn(),
  },
}))

const { testCasesAPI } = await import('@/lib/api')
const { HistoryPanel } = await import('../HistoryPanel')

const mockGetHistory = testCasesAPI.getHistory as ReturnType<typeof vi.fn>

const SAMPLE = [
  {
    sha: '8d2e41f', fullSha: '8d2e41f0000000000000000000000000000000aa',
    message: 'manual tighten', body: '',
    date: '2026-05-16T18:00:00.000Z',
    authorName: 'Alice', authorEmail: 'alice@example.com',
    phase: 'manual' as const,
  },
  {
    sha: 'a3f1c8d', fullSha: 'a3f1c8d0000000000000000000000000000000bb',
    message: 'healer: stabilize after run #4f2', body: '',
    date: '2026-05-12T14:08:00.000Z',
    authorName: 'ottotester-healer', authorEmail: 'healer@ottotester.local',
    phase: 'healer' as const,
  },
  {
    sha: '3c14a90', fullSha: '3c14a900000000000000000000000000000000cc',
    message: 'generator: initial', body: '',
    date: '2026-05-08T10:00:00.000Z',
    authorName: 'ottotester-generator', authorEmail: 'generator@ottotester.local',
    phase: 'generator' as const,
  },
  {
    sha: '7d8b2e5', fullSha: '7d8b2e50000000000000000000000000000000dd',
    message: 'ui-edit: legacy', body: '',
    date: '2026-05-04T09:00:00.000Z',
    authorName: 'ottotester-ui-edit', authorEmail: 'ui-edit@ottotester.local',
    phase: 'manual-anon' as const,
  },
]

beforeEach(() => {
  mockGetHistory.mockReset()
})

describe('HistoryPanel', () => {
  it('shows a loading state then renders one row per entry', async () => {
    mockGetHistory.mockResolvedValueOnce(SAMPLE)
    render(<HistoryPanel testCaseId="tc-1" selectedSha={null} onSelect={() => {}} onClose={() => {}} />)
    expect(screen.getByText('Loading history…')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('4 commits')).toBeInTheDocument())
    expect(screen.getByText('manual tighten')).toBeInTheDocument()
    expect(screen.getByText('healer: stabilize after run #4f2')).toBeInTheDocument()
    expect(screen.getByText('generator: initial')).toBeInTheDocument()
  })

  it('marks the newest commit as current', async () => {
    mockGetHistory.mockResolvedValueOnce(SAMPLE)
    render(<HistoryPanel testCaseId="tc-1" selectedSha={null} onSelect={() => {}} onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText('· current')).toBeInTheDocument())
  })

  it('Healer filter chip hides non-healer rows', async () => {
    const user = userEvent.setup()
    mockGetHistory.mockResolvedValueOnce(SAMPLE)
    render(<HistoryPanel testCaseId="tc-1" selectedSha={null} onSelect={() => {}} onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText('manual tighten')).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: /^Healer$/ }))
    expect(screen.queryByText('manual tighten')).not.toBeInTheDocument()
    expect(screen.queryByText('generator: initial')).not.toBeInTheDocument()
    expect(screen.getByText('healer: stabilize after run #4f2')).toBeInTheDocument()
  })

  it('Manual filter chip matches both manual and manual-anon entries', async () => {
    const user = userEvent.setup()
    mockGetHistory.mockResolvedValueOnce(SAMPLE)
    render(<HistoryPanel testCaseId="tc-1" selectedSha={null} onSelect={() => {}} onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText('manual tighten')).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: /^Manual$/ }))
    expect(screen.getByText('manual tighten')).toBeInTheDocument()
    expect(screen.getByText('ui-edit: legacy')).toBeInTheDocument()
    expect(screen.queryByText('healer: stabilize after run #4f2')).not.toBeInTheDocument()
    expect(screen.queryByText('generator: initial')).not.toBeInTheDocument()
  })

  it('fires onSelect with the full sha when a row is clicked', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    mockGetHistory.mockResolvedValueOnce(SAMPLE)
    render(<HistoryPanel testCaseId="tc-1" selectedSha={null} onSelect={onSelect} onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText('healer: stabilize after run #4f2')).toBeInTheDocument())

    await user.click(screen.getByText('healer: stabilize after run #4f2'))
    expect(onSelect).toHaveBeenCalledWith('a3f1c8d0000000000000000000000000000000bb')
  })

  it('clicking the already-selected row clears selection', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    mockGetHistory.mockResolvedValueOnce(SAMPLE)
    render(
      <HistoryPanel
        testCaseId="tc-1"
        selectedSha={'a3f1c8d0000000000000000000000000000000bb'}
        onSelect={onSelect}
        onClose={() => {}}
      />,
    )
    await waitFor(() => expect(screen.getByText('healer: stabilize after run #4f2')).toBeInTheDocument())

    await user.click(screen.getByText('healer: stabilize after run #4f2'))
    expect(onSelect).toHaveBeenCalledWith(null)
  })

  it('renders an empty-history state when the api returns []', async () => {
    mockGetHistory.mockResolvedValueOnce([])
    render(<HistoryPanel testCaseId="tc-1" selectedSha={null} onSelect={() => {}} onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText('No history yet.')).toBeInTheDocument())
  })

  it('renders an alert on api failure', async () => {
    mockGetHistory.mockRejectedValueOnce(new Error('boom'))
    render(<HistoryPanel testCaseId="tc-1" selectedSha={null} onSelect={() => {}} onClose={() => {}} />)
    await waitFor(() => {
      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent('boom')
    })
  })

  it('does NOT render a Restore button on the current row', async () => {
    mockGetHistory.mockResolvedValueOnce(SAMPLE)
    render(
      <HistoryPanel
        testCaseId="tc-1"
        selectedSha={null}
        onSelect={() => {}}
        onClose={() => {}}
        onRestore={() => {}}
      />,
    )
    await waitFor(() => expect(screen.getByText('manual tighten')).toBeInTheDocument())
    // SAMPLE[0] is the newest (current) entry. Three Restore buttons
    // for the other three rows — none for the current one.
    const restoreButtons = screen.getAllByRole('button', { name: /^Restore /i })
    expect(restoreButtons).toHaveLength(SAMPLE.length - 1)
  })

  it('fires onRestore with (entry, currentSha) when Restore is clicked on a non-current row', async () => {
    const user = userEvent.setup()
    const onRestore = vi.fn()
    mockGetHistory.mockResolvedValueOnce(SAMPLE)
    render(
      <HistoryPanel
        testCaseId="tc-1"
        selectedSha={null}
        onSelect={() => {}}
        onClose={() => {}}
        onRestore={onRestore}
      />,
    )
    await waitFor(() => expect(screen.getByText('healer: stabilize after run #4f2')).toBeInTheDocument())
    // Click the Restore button on the healer row (SAMPLE[1]).
    await user.click(screen.getByRole('button', { name: `Restore ${SAMPLE[1].sha}` }))
    expect(onRestore).toHaveBeenCalledTimes(1)
    expect(onRestore).toHaveBeenCalledWith(SAMPLE[1], SAMPLE[0].fullSha)
  })

  it('clicking Restore does not also trigger row selection', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onRestore = vi.fn()
    mockGetHistory.mockResolvedValueOnce(SAMPLE)
    render(
      <HistoryPanel
        testCaseId="tc-1"
        selectedSha={null}
        onSelect={onSelect}
        onClose={() => {}}
        onRestore={onRestore}
      />,
    )
    await waitFor(() => expect(screen.getByText('healer: stabilize after run #4f2')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: `Restore ${SAMPLE[1].sha}` }))
    expect(onRestore).toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('offers Undo this copy on the entry a copy saved, while it can be undone', async () => {
    const user = userEvent.setup()
    const onUndoCopy = vi.fn()
    const onSelect = vi.fn()
    mockGetHistory.mockResolvedValueOnce([
      { ...SAMPLE[0], message: 'Copied from Local', copyId: 'copy-1', copyUndoable: true },
      { ...SAMPLE[1], copyId: 'copy-0', copyUndoable: false },
      SAMPLE[2],
    ])
    render(<HistoryPanel testCaseId="tc-1" selectedSha={null} onSelect={onSelect} onClose={() => {}} onUndoCopy={onUndoCopy} />)
    await waitFor(() => expect(screen.getByText('Copied from Local')).toBeInTheDocument())
    const undo = screen.getAllByRole('button', { name: 'Undo this copy' })
    expect(undo).toHaveLength(1)
    await user.click(undo[0])
    expect(onUndoCopy).toHaveBeenCalledWith('copy-1', 'copy')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('offers Undo this import on the entry an import saved', async () => {
    const user = userEvent.setup()
    const onUndoCopy = vi.fn()
    mockGetHistory.mockResolvedValueOnce([
      { ...SAMPLE[0], message: 'Imported from Demo Shop · Local', copyId: 'copy-2', copyUndoable: true, copyKind: 'import' },
      SAMPLE[1],
    ])
    render(<HistoryPanel testCaseId="tc-1" selectedSha={null} onSelect={() => {}} onClose={() => {}} onUndoCopy={onUndoCopy} />)
    await waitFor(() => expect(screen.getByText('Imported from Demo Shop · Local')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Undo this copy' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Undo this import' }))
    expect(onUndoCopy).toHaveBeenCalledWith('copy-2', 'import')
  })
})
