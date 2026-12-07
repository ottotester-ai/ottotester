/**
 * PromptDetailPage — the "Used by" line a shared block shows (and that it
 * stays after a tag edit, which replaces the page's copy of the prompt),
 * the notice offering an edited prompt's current default, and the
 * warnings the save checks return.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import type { AdminPromptDetail, AdminPromptRow } from '@/lib/api'

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    adminPromptsAPI: { ...actual.adminPromptsAPI, get: vi.fn(), updateTags: vi.fn(), createVersion: vi.fn(), activate: vi.fn() },
  }
})

// The real editors load Monaco, which jsdom can't run.
vi.mock('@/pages/Tests/components/MonacoCodePane', () => ({
  MonacoCodePane: ({ value, onChange, readOnly }: { value: string; onChange?: (v: string) => void; readOnly?: boolean }) => (
    readOnly === false
      ? <textarea aria-label="Prompt text" value={value} onChange={e => onChange?.(e.target.value)} />
      : <div data-testid="monaco-pane">{value}</div>
  ),
}))
vi.mock('@/pages/Tests/components/DiffPane', () => ({ DiffPane: () => <div data-testid="diff-pane" /> }))

const { adminPromptsAPI } = await import('@/lib/api')
const { ConfirmProvider } = await import('@/hooks/useConfirm')
const { ToastProvider } = await import('@/hooks/useToast')
const { PromptDetailPage } = await import('../Detail')
const getMock = adminPromptsAPI.get as ReturnType<typeof vi.fn>
const updateTagsMock = adminPromptsAPI.updateTags as ReturnType<typeof vi.fn>
const createVersionMock = adminPromptsAPI.createVersion as ReturnType<typeof vi.fn>
const activateMock = adminPromptsAPI.activate as ReturnType<typeof vi.fn>

function row(overrides: Partial<AdminPromptRow>): AdminPromptRow {
  return {
    _id: 'p-1', name: 'shared.playwrightCodeRules', type: 'shared', tags: ['selectors'],
    activeVersionId: 'v-1', nextVersion: 2, comments: [],
    createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-21T00:00:00Z',
    ...overrides,
  }
}

function detail(prompt: AdminPromptRow, usedBy: AdminPromptDetail['usedBy']): AdminPromptDetail {
  return {
    prompt,
    versions: [{
      _id: 'v-1', promptId: prompt._id, version: 1, body: 'rules', authorUserId: 'system',
      commitMessage: 'seed', activatedAt: '2026-11-01T00:00:00Z', expiredAt: null,
      createdAt: '2026-11-01T00:00:00Z',
    } as AdminPromptDetail['versions'][number]],
    usedBy,
  }
}

function renderPage() {
  return render(
    <ToastProvider>
      <ConfirmProvider>
        <MemoryRouter initialEntries={['/admin/models/prompts/p-1']}>
          <Routes><Route path="/admin/models/prompts/:id" element={<PromptDetailPage />} /></Routes>
        </MemoryRouter>
      </ConfirmProvider>
    </ToastProvider>,
  )
}

beforeEach(() => {
  getMock.mockReset()
  updateTagsMock.mockReset()
  createVersionMock.mockReset()
  activateMock.mockReset()
})

describe('PromptDetailPage — Used by', () => {
  it('names the agents that use a shared block', async () => {
    getMock.mockResolvedValueOnce(detail(row({}), ['generator', 'healer']))
    renderPage()
    await waitFor(() => expect(screen.getByText('Used by')).toBeInTheDocument())
    expect(screen.getByText('Generator')).toBeInTheDocument()
    expect(screen.getByText('Healer')).toBeInTheDocument()
    expect(screen.getByText(/Activating a new version changes what each of these agents is told/)).toBeInTheDocument()
  })

  it('keeps the list after adding a tag', async () => {
    const user = userEvent.setup()
    getMock.mockResolvedValueOnce(detail(row({}), ['generator', 'healer']))
    // The tag call returns the bare row, with no usedBy, as the server does.
    updateTagsMock.mockResolvedValueOnce(row({ tags: ['selectors', 'tuned'] }))
    renderPage()
    await waitFor(() => expect(screen.getByText('Healer')).toBeInTheDocument())
    await user.type(screen.getByRole('textbox', { name: 'New tag' }), 'tuned{Enter}')
    await waitFor(() => expect(screen.getByText('tuned')).toBeInTheDocument())
    expect(screen.getByText('Generator')).toBeInTheDocument()
    expect(screen.getByText('Healer')).toBeInTheDocument()
  })

  it('keeps the list after removing a tag', async () => {
    const user = userEvent.setup()
    getMock.mockResolvedValueOnce(detail(row({}), ['generator', 'healer']))
    updateTagsMock.mockResolvedValueOnce(row({ tags: [] }))
    renderPage()
    await waitFor(() => expect(screen.getByText('Healer')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Remove tag selectors' }))
    await waitFor(() => expect(screen.queryByText('selectors')).not.toBeInTheDocument())
    expect(screen.getByText('Generator')).toBeInTheDocument()
    expect(screen.getByText('Healer')).toBeInTheDocument()
  })

  it('says which agents couldn\'t be read, when one\'s prompt can\'t be built', async () => {
    getMock.mockResolvedValueOnce({ ...detail(row({}), ['generator']), usedByUnread: ['healer'] })
    renderPage()
    await waitFor(() => expect(screen.getByText('Used by')).toBeInTheDocument())
    expect(screen.getByText(/Couldn't read: Healer/)).toBeInTheDocument()
  })

  it('says "No agents" for a shared prompt no agent uses', async () => {
    getMock.mockResolvedValueOnce(detail(row({ name: 'shared.madeByHand' }), []))
    renderPage()
    await waitFor(() => expect(screen.getByText('No agents')).toBeInTheDocument())
    expect(screen.queryByText(/changes what each of these agents is told/)).not.toBeInTheDocument()
  })

  it('shows no Used by line on an agent\'s own prompt', async () => {
    getMock.mockResolvedValueOnce(detail(row({ name: 'generator.system', type: 'generator' }), null))
    renderPage()
    await waitFor(() => expect(screen.getByText('generator.system', { selector: 'span' })).toBeInTheDocument())
    expect(screen.queryByText('Used by')).not.toBeInTheDocument()
  })
})

// ── The current default ──────────────────────────────────────────────

const EDITED = row({ name: 'generator.system', type: 'generator', nextVersion: 2 })
const NOTICE = /Your prompt differs from the current default/

function edited(currentDefault: string | null): AdminPromptDetail {
  return { ...detail(EDITED, null), currentDefault }
}

describe('PromptDetailPage — the current default', () => {
  it('shows the notice when the edited prompt differs from the current default', async () => {
    getMock.mockResolvedValueOnce(edited('The default.'))
    renderPage()
    await waitFor(() => expect(screen.getByText(NOTICE)).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Use the current default' })).toBeInTheDocument()
  })

  it('shows no notice when there is no default to offer', async () => {
    getMock.mockResolvedValueOnce(edited(null))
    renderPage()
    await waitFor(() => expect(screen.getByText('generator.system', { selector: 'span' })).toBeInTheDocument())
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument()
  })

  it('compares the active text with the default, and hides the comparison again', async () => {
    const user = userEvent.setup()
    getMock.mockResolvedValueOnce(edited('The default.'))
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Compare' }))
    expect(screen.getByTestId('diff-pane')).toBeInTheDocument()
    expect(screen.getByText(/Comparing v1 \(current\) ↔ current default/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Hide comparison' }))
    expect(screen.queryByTestId('diff-pane')).not.toBeInTheDocument()
  })

  it('asks first in plain words, and Cancel saves nothing', async () => {
    const user = userEvent.setup()
    getMock.mockResolvedValueOnce(edited('The default.'))
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Use the current default' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Activate v2?')
    expect(dialog).toHaveTextContent('saved when you confirm')
    expect(dialog).toHaveTextContent('you can make it active again at any time')
    expect(dialog.textContent).not.toMatch(/pointer|cache/i)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(createVersionMock).not.toHaveBeenCalled()
    expect(activateMock).not.toHaveBeenCalled()
  })

  it('on confirm, saves the default as a new version, makes it active, and the notice goes', async () => {
    const user = userEvent.setup()
    getMock.mockResolvedValueOnce(edited('The default.')).mockResolvedValueOnce(edited(null))
    createVersionMock.mockResolvedValueOnce({ _id: 'v-2', version: 2 })
    activateMock.mockResolvedValueOnce({})
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Use the current default' }))
    await user.click(await screen.findByRole('button', { name: 'Activate v2' }))
    await waitFor(() => expect(screen.queryByText(NOTICE)).not.toBeInTheDocument())
    expect(createVersionMock).toHaveBeenCalledWith('p-1', { body: 'The default.', commitMessage: 'Use the current default' })
    expect(activateMock).toHaveBeenCalledWith('p-1', 'v-2')
    expect(await screen.findByText('Now using the current default')).toBeInTheDocument()
  })

  it('shows what the save check found, as any save does', async () => {
    const user = userEvent.setup()
    getMock.mockResolvedValueOnce(edited('The default.')).mockResolvedValueOnce(edited(null))
    createVersionMock.mockResolvedValueOnce({ _id: 'v-2', version: 2, check: { status: 'unfinished', reason: 'tools not ready' } })
    activateMock.mockResolvedValueOnce({})
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Use the current default' }))
    await user.click(await screen.findByRole('button', { name: 'Activate v2' }))
    expect(await screen.findByText("Saved as v2. Its text couldn't be checked this time.")).toBeInTheDocument()
  })

  it('keeps the old version in the list, where it can be made active again', async () => {
    const user = userEvent.setup()
    const after = edited(null)
    after.prompt = { ...after.prompt, activeVersionId: 'v-2' }
    after.versions = [
      { ...after.versions[0], _id: 'v-2', version: 2, commitMessage: 'Use the current default' },
      { ...after.versions[0], activatedAt: '2026-11-01T00:00:00Z', expiredAt: '2026-11-29T00:00:00Z' },
    ]
    getMock.mockResolvedValueOnce(edited('The default.')).mockResolvedValueOnce(after)
    createVersionMock.mockResolvedValueOnce({ _id: 'v-2', version: 2 })
    activateMock.mockResolvedValueOnce({})
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Use the current default' }))
    await user.click(await screen.findByRole('button', { name: 'Activate v2' }))
    expect(await screen.findByRole('button', { name: 'Activate v1' })).toBeInTheDocument()
  })

  it('when activating fails, says the version was saved, and Try again activates that same version', async () => {
    const user = userEvent.setup()
    getMock.mockResolvedValue(edited('The default.'))
    createVersionMock.mockResolvedValueOnce({ _id: 'v-2', version: 2 })
    activateMock.mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce({})
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Use the current default' }))
    await user.click(await screen.findByRole('button', { name: 'Activate v2' }))
    expect(await screen.findByText("v2 was saved, but it isn't active yet.")).toBeInTheDocument()
    expect(screen.queryByText('Now using the current default')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(activateMock).toHaveBeenCalledTimes(2))
    expect(activateMock).toHaveBeenLastCalledWith('p-1', 'v-2')
    expect(createVersionMock).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByText("v2 was saved, but it isn't active yet.")).not.toBeInTheDocument())
  })
})

// ── Save warnings ────────────────────────────────────────────────────

async function saveNewVersion(user: ReturnType<typeof userEvent.setup>, opts: { publish: boolean }) {
  await user.click(await screen.findByRole('button', { name: 'Edit body' }))
  await user.type(screen.getByLabelText('Prompt text'), ' more')
  await user.click(screen.getByRole('button', { name: 'Save new version' }))
  await user.type(await screen.findByLabelText(/Commit message/), 'tweak')
  if (!opts.publish) await user.click(screen.getByRole('checkbox'))
  await user.click(screen.getByRole('button', { name: opts.publish ? 'Save & publish' : 'Save as draft' }))
}

const WARNED = {
  _id: 'v-2', version: 2,
  check: { status: 'checked', warnings: [{ check: 'tool name', line: 3, phrase: 'browser_teleport', message: "browser_teleport isn't one of the agents' browser tools." }] },
}

describe('PromptDetailPage — save warnings', () => {
  it('after "Save as draft", lists each warning on its line, until closed', async () => {
    const user = userEvent.setup()
    getMock.mockResolvedValue(edited(null))
    createVersionMock.mockResolvedValueOnce(WARNED)
    renderPage()
    await saveNewVersion(user, { publish: false })
    expect(await screen.findByText('Saved as v2. Some of its text may be wrong.')).toBeInTheDocument()
    expect(screen.getByText('Line 3')).toBeInTheDocument()
    expect(screen.getByText("browser_teleport isn't one of the agents' browser tools.")).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByText('Saved as v2. Some of its text may be wrong.')).not.toBeInTheDocument()
  })

  it('after "Save & publish" too', async () => {
    const user = userEvent.setup()
    getMock.mockResolvedValue(edited(null))
    createVersionMock.mockResolvedValueOnce(WARNED)
    activateMock.mockResolvedValueOnce({})
    renderPage()
    await saveNewVersion(user, { publish: true })
    expect(await screen.findByText('Saved as v2. Some of its text may be wrong.')).toBeInTheDocument()
    expect(activateMock).toHaveBeenCalledWith('p-1', 'v-2')
  })

  it('says when the check couldn\'t finish, and that the save worked', async () => {
    const user = userEvent.setup()
    getMock.mockResolvedValue(edited(null))
    createVersionMock.mockResolvedValueOnce({ _id: 'v-2', version: 2, check: { status: 'unfinished', reason: 'tools not ready' } })
    renderPage()
    await saveNewVersion(user, { publish: false })
    expect(await screen.findByText("Saved as v2. Its text couldn't be checked this time.")).toBeInTheDocument()
    expect(screen.getByText(/The save worked/)).toBeInTheDocument()
  })

  it('shows nothing when the checks found no problems', async () => {
    const user = userEvent.setup()
    getMock.mockResolvedValue(edited(null))
    createVersionMock.mockResolvedValueOnce({ _id: 'v-2', version: 2, check: { status: 'checked', warnings: [] } })
    renderPage()
    await saveNewVersion(user, { publish: false })
    await waitFor(() => expect(createVersionMock).toHaveBeenCalled())
    expect(screen.queryByText(/Saved as v2/)).not.toBeInTheDocument()
  })
})
