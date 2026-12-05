/**
 * AccountSettings → Tokens — frontend wiring tests.
 *
 * The full create / list / revoke round-trip is covered by the
 * server-side `apiKey.integration.test.ts`; this file pins the
 * frontend wiring: list call fires on mount, the create form posts
 * the right shape (name + workspaceIds + expiresIn), the post-create
 * `'shown'` view renders correctly, Dismiss returns to the list with
 * the new row highlighted, and Revoke reloads the list.
 *
 * The post-create state was reshaped from a banner-on-top-of-the-
 * form composite into a distinct `'shown'` view. The tests below pin
 * the new shape: NO "Generate token" button while the banner is up,
 * Copy is icon-only with descriptive aria-label, Dismiss receives
 * focus on mount, Dismiss removes the plaintext from the DOM, and
 * the post-Dismiss list shows the new row with the highlight class.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockListTokens = vi.fn()
const mockCreateToken = vi.fn()
const mockDeleteToken = vi.fn()
const mockListWorkspaces = vi.fn()

vi.mock('@/auth/authClient', () => ({
  authClient: {
    apiKey: {
      list: (...args: unknown[]) => mockListTokens(...args),
      create: (...args: unknown[]) => mockCreateToken(...args),
      delete: (...args: unknown[]) => mockDeleteToken(...args),
    },
  },
}))

vi.mock('@/lib/api', () => ({
  workspacesAPI: {
    list: (...args: unknown[]) => mockListWorkspaces(...args),
  },
}))

const { AccountTokens } = await import('../Tokens')
// AccountTokens now uses `useConfirm`, which mandates a
// `ConfirmProvider` in the tree. Wrap every render through `renderTab`
// so each test gets a fresh provider — the imperative dialog is rendered
// by the provider, not by the page itself.
const { ConfirmProvider } = await import('@/hooks/useConfirm')

const writeText = vi.fn<(s: string) => Promise<void>>()

beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined)
  // The CopyIconButton calls navigator.clipboard.writeText; without a
  // stub jsdom throws "Cannot read properties of undefined" on click.
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  })
})

afterEach(() => {
  mockListTokens.mockReset()
  mockCreateToken.mockReset()
  mockDeleteToken.mockReset()
  mockListWorkspaces.mockReset()
})

function renderTab() {
  return render(
    <MemoryRouter>
      <ConfirmProvider>
        <AccountTokens />
      </ConfirmProvider>
    </MemoryRouter>,
  )
}

describe('AccountTokens', () => {
  it('lists existing tokens on mount', async () => {
    mockListTokens.mockResolvedValue({
      data: {
        apiKeys: [
          {
            id: 'k-1',
            name: 'eval-harness laptop',
            prefix: 'otto_pat_',
            start: 'AbCd',
            createdAt: '2026-04-01T00:00:00.000Z',
            expiresAt: '2026-07-01T00:00:00.000Z',
            metadata: { workspaceIds: [] },
          },
        ],
        total: 1,
      },
      error: null,
    })

    renderTab()

    await waitFor(() => {
      expect(mockListTokens).toHaveBeenCalledOnce()
    })
    expect(await screen.findByText('eval-harness laptop')).toBeInTheDocument()
    expect(screen.getByText(/All workspaces/)).toBeInTheDocument()
    expect(screen.getByText(/otto_pat_AbCd/)).toBeInTheDocument()
  })

  it('shows the empty state when there are no tokens', async () => {
    mockListTokens.mockResolvedValue({ data: { apiKeys: [], total: 0 }, error: null })
    renderTab()
    expect(await screen.findByText(/No API tokens yet/)).toBeInTheDocument()
  })

  it('creates a token with workspaceIds empty when "All" is selected', async () => {
    mockListTokens.mockResolvedValue({ data: { apiKeys: [], total: 0 }, error: null })
    mockListWorkspaces.mockResolvedValue([
      { _id: 'ws-a', orgId: 'o', name: 'Workspace A', createdAt: '', updatedAt: '' },
    ])
    mockCreateToken.mockResolvedValue({
      data: { id: 'k-new', key: 'otto_pat_brand-new-secret' },
      error: null,
    })

    renderTab()
    const user = userEvent.setup()
    const generate = await screen.findByRole('button', { name: 'Generate token' })
    await user.click(generate)

    await user.type(screen.getByPlaceholderText(/eval-harness laptop/), 'CI runner')
    await user.click(screen.getByRole('button', { name: 'Create token' }))

    await waitFor(() => expect(mockCreateToken).toHaveBeenCalledOnce())
    expect(mockCreateToken).toHaveBeenCalledWith({
      name: 'CI runner',
      expiresIn: 60 * 60 * 24 * 90,
      metadata: { workspaceIds: [] },
    })
    expect(await screen.findByText(/Token created — copy it now/)).toBeInTheDocument()
    expect(screen.getByLabelText('New API token')).toHaveValue('otto_pat_brand-new-secret')
  })

  it('shows the post-create state with only a Dismiss primary action and no Generate token button', async () => {
    mockListTokens.mockResolvedValue({ data: { apiKeys: [], total: 0 }, error: null })
    mockListWorkspaces.mockResolvedValue([])
    mockCreateToken.mockResolvedValue({
      data: { id: 'k-new', key: 'otto_pat_brand-new-secret' },
      error: null,
    })

    renderTab()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Generate token' }))
    await user.type(screen.getByPlaceholderText(/eval-harness laptop/), 'CI runner')
    await user.click(screen.getByRole('button', { name: 'Create token' }))

    // Banner is up; the only primary action is Dismiss. No Generate
    // token button lingers, and no Create token button from the form.
    expect(await screen.findByRole('button', { name: 'Dismiss' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Generate token' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create token' })).not.toBeInTheDocument()
  })

  it('renders the Copy button icon-only with the descriptive ARIA label', async () => {
    mockListTokens.mockResolvedValue({ data: { apiKeys: [], total: 0 }, error: null })
    mockListWorkspaces.mockResolvedValue([])
    mockCreateToken.mockResolvedValue({
      data: { id: 'k-new', key: 'otto_pat_brand-new-secret' },
      error: null,
    })

    renderTab()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Generate token' }))
    await user.type(screen.getByPlaceholderText(/eval-harness laptop/), 'CI runner')
    await user.click(screen.getByRole('button', { name: 'Create token' }))

    const copyBtn = await screen.findByRole('button', { name: 'Copy token to clipboard' })
    // Icon-only — no visible text inside the button. The Lucide icon
    // is rendered as inline SVG; .textContent ignores SVG glyph text
    // so an empty string here pins that no text label sneaks in.
    expect(copyBtn.textContent).toBe('')
    expect(copyBtn).toHaveAttribute('title', 'Copy to clipboard')
  })

  it('copies the plaintext to the clipboard and flips the icon to "Copied!" briefly', async () => {
    mockListTokens.mockResolvedValue({ data: { apiKeys: [], total: 0 }, error: null })
    mockListWorkspaces.mockResolvedValue([])
    mockCreateToken.mockResolvedValue({
      data: { id: 'k-new', key: 'otto_pat_brand-new-secret' },
      error: null,
    })

    renderTab()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Generate token' }))
    await user.type(screen.getByPlaceholderText(/eval-harness laptop/), 'CI runner')
    await user.click(screen.getByRole('button', { name: 'Create token' }))

    const copyBtn = await screen.findByRole('button', { name: 'Copy token to clipboard' })
    // userEvent v14 installs its own clipboard stub on the user
    // instance during `userEvent.setup()`, which shadows the mock we
    // installed in beforeEach. Re-install it right before the click
    // and bypass userEvent.click — same pattern as the CopyIconButton
    // unit tests.
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    fireEvent.click(copyBtn)
    await act(async () => {})
    expect(writeText).toHaveBeenCalledWith('otto_pat_brand-new-secret')
    // CopyIconButton flips the accessible name to "Copied!" for ~1.5s.
    expect(screen.getByRole('button', { name: 'Copied!' })).toBeInTheDocument()
  })

  it('focuses the Dismiss button when the post-create state mounts', async () => {
    mockListTokens.mockResolvedValue({ data: { apiKeys: [], total: 0 }, error: null })
    mockListWorkspaces.mockResolvedValue([])
    mockCreateToken.mockResolvedValue({
      data: { id: 'k-new', key: 'otto_pat_brand-new-secret' },
      error: null,
    })

    renderTab()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Generate token' }))
    await user.type(screen.getByPlaceholderText(/eval-harness laptop/), 'CI runner')
    await user.click(screen.getByRole('button', { name: 'Create token' }))

    const dismiss = await screen.findByRole('button', { name: 'Dismiss' })
    expect(dismiss).toHaveFocus()
  })

  it('removes the plaintext from the DOM on Dismiss and renders the new row highlighted at the top', async () => {
    // First list: empty (so the form is the only thing). After create
    // the component reloads — second list call returns the new token
    // row, which is what the highlight should pick up.
    mockListTokens.mockResolvedValueOnce({
      data: { apiKeys: [], total: 0 },
      error: null,
    })
    mockListTokens.mockResolvedValueOnce({
      data: {
        apiKeys: [
          {
            id: 'k-new',
            name: 'CI runner',
            prefix: 'otto_pat_',
            start: 'Brnd',
            createdAt: '2026-06-01T00:00:00.000Z',
            expiresAt: '2026-09-01T00:00:00.000Z',
            metadata: { workspaceIds: [] },
          },
        ],
        total: 1,
      },
      error: null,
    })
    mockListWorkspaces.mockResolvedValue([])
    mockCreateToken.mockResolvedValue({
      data: { id: 'k-new', key: 'otto_pat_brand-new-secret' },
      error: null,
    })

    renderTab()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Generate token' }))
    await user.type(screen.getByPlaceholderText(/eval-harness laptop/), 'CI runner')
    await user.click(screen.getByRole('button', { name: 'Create token' }))

    // Sanity: banner is up with the plaintext visible.
    expect(await screen.findByDisplayValue('otto_pat_brand-new-secret')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Dismiss' }))

    // Plaintext is no longer anywhere in the rendered DOM — neither
    // as a value nor as text content.
    expect(screen.queryByDisplayValue('otto_pat_brand-new-secret')).not.toBeInTheDocument()
    expect(screen.queryByText(/brand-new-secret/)).not.toBeInTheDocument()

    // The new row is rendered with the highlight class applied so the
    // customer's eye lands on the confirmation. Pinning the class
    // application (not the fade timing) is the load-bearing check.
    const newRow = await screen.findByTestId('new-token-row')
    expect(newRow).toHaveTextContent('CI runner')
    expect(newRow.className).toMatch(/bg-success/)
  })

  it('creates a token scoped to picked workspaces when "Limit" is selected', async () => {
    mockListTokens.mockResolvedValue({ data: { apiKeys: [], total: 0 }, error: null })
    mockListWorkspaces.mockResolvedValue([
      { _id: 'ws-a', orgId: 'o', name: 'Workspace A', createdAt: '', updatedAt: '' },
      { _id: 'ws-b', orgId: 'o', name: 'Workspace B', createdAt: '', updatedAt: '' },
    ])
    mockCreateToken.mockResolvedValue({
      data: { id: 'k-scoped', key: 'otto_pat_scoped' },
      error: null,
    })

    renderTab()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Generate token' }))
    await user.type(screen.getByPlaceholderText(/eval-harness laptop/), 'Workspace A only')
    await user.click(screen.getByLabelText('Limit to specific workspaces'))
    const wsA = await screen.findByLabelText('Workspace A')
    await user.click(wsA)
    await user.click(screen.getByRole('button', { name: 'Create token' }))

    await waitFor(() => expect(mockCreateToken).toHaveBeenCalledOnce())
    expect(mockCreateToken).toHaveBeenCalledWith({
      name: 'Workspace A only',
      expiresIn: 60 * 60 * 24 * 90,
      metadata: { workspaceIds: ['ws-a'] },
    })
  })

  it('refuses to submit when "Limit" picked but no workspace chosen', async () => {
    mockListTokens.mockResolvedValue({ data: { apiKeys: [], total: 0 }, error: null })
    mockListWorkspaces.mockResolvedValue([
      { _id: 'ws-a', orgId: 'o', name: 'Workspace A', createdAt: '', updatedAt: '' },
    ])

    renderTab()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Generate token' }))
    await user.type(screen.getByPlaceholderText(/eval-harness laptop/), 'Empty scope attempt')
    await user.click(screen.getByLabelText('Limit to specific workspaces'))
    await user.click(screen.getByRole('button', { name: 'Create token' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/at least one workspace/i)
    expect(mockCreateToken).not.toHaveBeenCalled()
  })

  it('revokes a token via apiKey.delete and reloads the list', async () => {
    mockListTokens.mockResolvedValueOnce({
      data: {
        apiKeys: [
          {
            id: 'k-revoke',
            name: 'Disposable',
            prefix: 'otto_pat_',
            start: 'Xy12',
            createdAt: '2026-04-01T00:00:00.000Z',
            expiresAt: null,
            metadata: null,
          },
        ],
        total: 1,
      },
      error: null,
    })
    mockListTokens.mockResolvedValueOnce({ data: { apiKeys: [], total: 0 }, error: null })
    mockDeleteToken.mockResolvedValue({ data: {}, error: null })

    renderTab()
    const user = userEvent.setup()
    await screen.findByText('Disposable')
    await user.click(screen.getByRole('button', { name: 'Revoke' }))

    // Confirmation gate: the row button opens a dialog; the
    // mutation only fires after the destructive primary is clicked.
    expect(await screen.findByText('Revoke this token?')).toBeInTheDocument()
    expect(mockDeleteToken).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Revoke token' }))

    await waitFor(() => expect(mockDeleteToken).toHaveBeenCalledOnce())
    expect(mockDeleteToken).toHaveBeenCalledWith({ keyId: 'k-revoke' })
    expect(mockListTokens).toHaveBeenCalledTimes(2)
  })

  it('does NOT revoke when the user cancels the confirm dialog', async () => {
    // Verify the negative path. A misclick → Cancel doesn't
    // call apiKey.delete and doesn't reload the list.
    mockListTokens.mockResolvedValue({
      data: {
        apiKeys: [
          {
            id: 'k-keep',
            name: 'Keep me',
            prefix: 'otto_pat_',
            start: 'AaBb',
            createdAt: '2026-04-01T00:00:00.000Z',
            expiresAt: null,
            metadata: null,
          },
        ],
        total: 1,
      },
      error: null,
    })

    renderTab()
    const user = userEvent.setup()
    await screen.findByText('Keep me')
    await user.click(screen.getByRole('button', { name: 'Revoke' }))
    await screen.findByText('Revoke this token?')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(mockDeleteToken).not.toHaveBeenCalled()
    // Only the initial list load — no reload triggered by a canceled revoke.
    expect(mockListTokens).toHaveBeenCalledOnce()
  })

  describe('Coding agents', () => {
    const agentRow = {
      id: 'k-agent',
      name: 'Claude Code',
      prefix: 'otto_pat_',
      start: 'Ag3n',
      createdAt: '2026-11-15T00:00:00.000Z',
      expiresAt: '2027-02-13T00:00:00.000Z',
      lastRequest: new Date(Date.now() - 2 * 60_000).toISOString(),
      metadata: { source: 'coding-agent', agentName: 'Claude Code', workspaceIds: ['ws-1'] },
    }
    const ciRow = {
      id: 'k-ci',
      name: 'ci-pipeline',
      prefix: 'otto_pat_',
      start: 'x7Kq',
      createdAt: '2026-10-02T00:00:00.000Z',
      expiresAt: null,
      metadata: { workspaceIds: [] },
    }

    it("lists only API tokens, never a coding agent's token", async () => {
      mockListTokens.mockResolvedValue({ data: { apiKeys: [ciRow, agentRow], total: 2 }, error: null })
      renderTab()
      expect(await screen.findByText(/otto_pat_x7Kq/)).toBeInTheDocument()
      expect(screen.queryByText(/otto_pat_Ag3n/)).not.toBeInTheDocument()
      expect(screen.queryByText('Claude Code')).not.toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: 'Revoke' })).toHaveLength(1)
      expect(screen.queryByRole('button', { name: 'Disconnect' })).not.toBeInTheDocument()
      // The setup panel and the agents list moved to the Coding agents page.
      expect(screen.queryByText('Connect an agent')).not.toBeInTheDocument()
      expect(screen.queryByText('Connected coding agents')).not.toBeInTheDocument()
    })

    it('points to the Coding agents page in one line', async () => {
      mockListTokens.mockResolvedValue({ data: { apiKeys: [ciRow], total: 1 }, error: null })
      render(
        <MemoryRouter initialEntries={['/settings/account/tokens']}>
          <ConfirmProvider>
            <Routes>
              <Route path="/settings/account">
                <Route path="tokens" element={<AccountTokens />} />
              </Route>
            </Routes>
          </ConfirmProvider>
        </MemoryRouter>,
      )
      await screen.findByText(/otto_pat_x7Kq/)
      expect(screen.getByText(/Connecting a coding agent\?/)).toHaveTextContent(
        "Connecting a coding agent? Use Coding agents. It signs in through your browser, so you don't need a token.",
      )
      expect(screen.getByRole('link', { name: 'Coding agents' })).toHaveAttribute('href', '/settings/account/agents')
    })

    it('hides the pointer while a new token is shown', async () => {
      mockListTokens.mockResolvedValue({ data: { apiKeys: [], total: 0 }, error: null })
      mockListWorkspaces.mockResolvedValue([])
      mockCreateToken.mockResolvedValue({ data: { key: 'otto_pat_secretvalue', id: 'k-new' }, error: null })
      renderTab()
      const user = userEvent.setup()
      expect(await screen.findByText(/Connecting a coding agent\?/)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Generate token' }))
      await user.type(screen.getByLabelText('Name'), 'laptop')
      await user.click(screen.getByRole('button', { name: 'Create token' }))
      expect(await screen.findByRole('button', { name: 'Dismiss' })).toBeInTheDocument()
      expect(screen.queryByText(/Connecting a coding agent\?/)).not.toBeInTheDocument()
    })
  })
})
