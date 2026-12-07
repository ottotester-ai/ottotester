/**
 * RestoreCommitDialog — confirms a script restore from an older
 * revision. Covers:
 *   - pre-filled commit message in `restore: <phase> @ <sha>` form
 *   - shows the revision metadata (phase pill, sha, date, message)
 *   - plan-divergence callout renders only when the revision yaml
 *     differs from the current yaml (and stays hidden when both
 *     fetches return identical content OR when either fetch fails)
 *   - Restore button forwards the edited message + optional details
 *   - Cancel closes without firing onSubmit
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/lib/api', () => ({
  testCasesAPI: {
    getRevision: vi.fn(),
  },
}))

const { testCasesAPI } = await import('@/lib/api')
const { RestoreCommitDialog } = await import('../RestoreCommitDialog')

const mockGetRevision = testCasesAPI.getRevision as ReturnType<typeof vi.fn>

const REVISION = {
  sha: 'a3f1c8d',
  fullSha: 'a3f1c8d0000000000000000000000000000000bb',
  message: 'healer: stabilize after run #4f2',
  body: '',
  date: '2026-05-12T14:08:00.000Z',
  authorName: 'ottotester-healer',
  authorEmail: 'healer@ottotester.local',
  phase: 'healer' as const,
}

const AUTHOR = { name: 'Alice Smith', email: 'alice@example.com' }
const CURRENT_SHA = '8d2e41f0000000000000000000000000000000aa'

beforeEach(() => {
  mockGetRevision.mockReset()
})

describe('RestoreCommitDialog', () => {
  it('renders revision metadata and pre-fills "restore: <phase> @ <sha>"', async () => {
    mockGetRevision.mockResolvedValue({
      sha: 'x', scriptCode: 'same', yamlContent: 'same yaml',
    })
    render(
      <RestoreCommitDialog
        open
        onOpenChange={() => {}}
        testCaseId="tc-1"
        revision={REVISION}
        currentSha={CURRENT_SHA}
        author={AUTHOR}
        onSubmit={async () => {}}
      />,
    )
    expect(screen.getByText('healer: stabilize after run #4f2')).toBeInTheDocument()
    expect(screen.getByText('Healer')).toBeInTheDocument()
    const input = screen.getByLabelText(/Commit message/) as HTMLInputElement
    expect(input.value).toBe('restore: healer @ a3f1c8d')
  })

  it('shows the plan-divergence callout when the revision yaml differs from current', async () => {
    mockGetRevision.mockResolvedValueOnce({ sha: 'a', scriptCode: 'x', yamlContent: 'old plan' })
    mockGetRevision.mockResolvedValueOnce({ sha: 'b', scriptCode: 'x', yamlContent: 'new plan' })
    render(
      <RestoreCommitDialog
        open
        onOpenChange={() => {}}
        testCaseId="tc-1"
        revision={REVISION}
        currentSha={CURRENT_SHA}
        author={AUTHOR}
        onSubmit={async () => {}}
      />,
    )
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/plan also differs/i)
    })
  })

  it('does NOT show the divergence callout when both yamls match', async () => {
    mockGetRevision.mockResolvedValue({ sha: 'a', scriptCode: 'x', yamlContent: 'same' })
    render(
      <RestoreCommitDialog
        open
        onOpenChange={() => {}}
        testCaseId="tc-1"
        revision={REVISION}
        currentSha={CURRENT_SHA}
        author={AUTHOR}
        onSubmit={async () => {}}
      />,
    )
    // Give the parallel fetch a tick to settle, then assert no alert.
    await waitFor(() => expect(mockGetRevision).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  /** A revision whose file the server read: its format, every field, and
   * the fields the first format held. */
  function revisionWith(format: number, fields: Record<string, unknown>, firstFormatFields: Record<string, unknown>) {
    return { sha: 'x', scriptCode: 'x', yamlContent: `format ${format}`, plan: { format, fields, firstFormatFields } }
  }
  const STEPS = [{ perform: 'Open', expect: [] }]

  async function expectNoCallout() {
    await waitFor(() => expect(mockGetRevision).toHaveBeenCalledTimes(2))
    // Let the comparison settle before checking nothing was shown.
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  }

  it('does NOT show the callout when an older-format file only lacks fields added since', async () => {
    mockGetRevision.mockResolvedValueOnce(revisionWith(0, { name: 'Login', mcpSteps: STEPS }, { name: 'Login', mcpSteps: STEPS }))
    mockGetRevision.mockResolvedValueOnce(revisionWith(
      1,
      { name: 'Login', mcpSteps: [{ ...STEPS[0], observedLocators: [] }], cleanupSteps: [{ perform: 'Undo', expect: [] }] },
      { name: 'Login', mcpSteps: STEPS },
    ))
    render(
      <RestoreCommitDialog
        open
        onOpenChange={() => {}}
        testCaseId="tc-1"
        revision={REVISION}
        currentSha={CURRENT_SHA}
        author={AUTHOR}
        onSubmit={async () => {}}
      />,
    )
    await expectNoCallout()
  })

  it('shows the callout across formats when a field the older format held differs', async () => {
    mockGetRevision.mockResolvedValueOnce(revisionWith(0, {}, { name: 'Login', mcpSteps: STEPS }))
    mockGetRevision.mockResolvedValueOnce(revisionWith(1, {}, { name: 'Login', mcpSteps: [{ perform: 'Open the home page', expect: [] }] }))
    render(
      <RestoreCommitDialog
        open
        onOpenChange={() => {}}
        testCaseId="tc-1"
        revision={REVISION}
        currentSha={CURRENT_SHA}
        author={AUTHOR}
        onSubmit={async () => {}}
      />,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(/plan also differs/i)
  })

  it('shows the callout when cleanup steps were removed between two files of the same format', async () => {
    const core = { name: 'Login', mcpSteps: STEPS }
    mockGetRevision.mockResolvedValueOnce(revisionWith(1, { ...core, cleanupSteps: [{ perform: 'Undo', expect: [] }] }, core))
    mockGetRevision.mockResolvedValueOnce(revisionWith(1, core, core))
    render(
      <RestoreCommitDialog
        open
        onOpenChange={() => {}}
        testCaseId="tc-1"
        revision={REVISION}
        currentSha={CURRENT_SHA}
        author={AUTHOR}
        onSubmit={async () => {}}
      />,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent(/plan also differs/i)
  })

  it('does NOT show the callout when two files of the same format hold the same fields', async () => {
    const core = { name: 'Login', mcpSteps: STEPS }
    mockGetRevision.mockResolvedValueOnce(revisionWith(1, { ...core, stateId: 'a:b' }, core))
    mockGetRevision.mockResolvedValueOnce(revisionWith(1, { stateId: 'a:b', ...core }, core))
    render(
      <RestoreCommitDialog
        open
        onOpenChange={() => {}}
        testCaseId="tc-1"
        revision={REVISION}
        currentSha={CURRENT_SHA}
        author={AUTHOR}
        onSubmit={async () => {}}
      />,
    )
    await expectNoCallout()
  })

  it('omits the divergence callout when either fetch fails (best-effort)', async () => {
    mockGetRevision.mockRejectedValue(new Error('boom'))
    render(
      <RestoreCommitDialog
        open
        onOpenChange={() => {}}
        testCaseId="tc-1"
        revision={REVISION}
        currentSha={CURRENT_SHA}
        author={AUTHOR}
        onSubmit={async () => {}}
      />,
    )
    await waitFor(() => expect(mockGetRevision).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('forwards edited message + details to onSubmit', async () => {
    mockGetRevision.mockResolvedValue({ sha: 'a', scriptCode: 'x', yamlContent: 'same' })
    const onSubmit = vi.fn(async () => {})
    const user = userEvent.setup()
    render(
      <RestoreCommitDialog
        open
        onOpenChange={() => {}}
        testCaseId="tc-1"
        revision={REVISION}
        currentSha={CURRENT_SHA}
        author={AUTHOR}
        onSubmit={onSubmit}
      />,
    )
    const input = screen.getByLabelText(/Commit message/) as HTMLInputElement
    await user.clear(input)
    await user.type(input, 'restore: roll back broken selector')
    await user.type(screen.getByLabelText(/Details/), 'PR #7 broke things')
    await user.click(screen.getByRole('button', { name: 'Restore' }))
    expect(onSubmit).toHaveBeenCalledWith({
      message: 'restore: roll back broken selector',
      details: 'PR #7 broke things',
    })
  })

  it('Cancel does not fire onSubmit', async () => {
    mockGetRevision.mockResolvedValue({ sha: 'a', scriptCode: 'x', yamlContent: 'same' })
    const onSubmit = vi.fn(async () => {})
    const onOpenChange = vi.fn()
    const user = userEvent.setup()
    render(
      <RestoreCommitDialog
        open
        onOpenChange={onOpenChange}
        testCaseId="tc-1"
        revision={REVISION}
        currentSha={CURRENT_SHA}
        author={AUTHOR}
        onSubmit={onSubmit}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  // The page behind an open dialog is hidden from screen readers, so the
  // error shows in the dialog, which stays open.
  it('shows why the restore failed, and stays open', async () => {
    mockGetRevision.mockResolvedValue({ sha: 'x', scriptCode: 'same', yamlContent: 'same yaml' })
    const user = userEvent.setup()
    render(
      <RestoreCommitDialog
        open
        onOpenChange={() => {}}
        testCaseId="tc-1"
        revision={REVISION}
        currentSha={CURRENT_SHA}
        author={AUTHOR}
        onSubmit={async () => { throw new Error('That version is no longer stored') }}
      />,
    )
    const dialog = screen.getByRole('dialog', { name: 'Restore this version?' })
    await user.click(within(dialog).getByRole('button', { name: /^Restore/ }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('That version is no longer stored')
  })
})
