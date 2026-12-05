/**
 * AccountSettings → Coding agents: the page's wiring.
 *
 * Pins the page's parts and order (heading, setup panel, connected
 * agents), that only a coding agent's tokens are listed, with no token
 * text, the empty state, the load error, and Disconnect deleting the
 * agent's token after the confirm. What each setup tab shows is pinned
 * in AgentSetup.test.tsx.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mockListTokens = vi.fn()
const mockDeleteToken = vi.fn()

vi.mock('@/auth/authClient', () => ({
  authClient: {
    apiKey: {
      list: (...args: unknown[]) => mockListTokens(...args),
      delete: (...args: unknown[]) => mockDeleteToken(...args),
    },
  },
}))

const { AccountCodingAgents } = await import('../CodingAgents')
const { ConfirmProvider } = await import('@/hooks/useConfirm')

afterEach(() => {
  mockListTokens.mockReset()
  mockDeleteToken.mockReset()
})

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

function renderPage() {
  return render(
    <MemoryRouter>
      <ConfirmProvider>
        <AccountCodingAgents />
      </ConfirmProvider>
    </MemoryRouter>,
  )
}

/** The connected agent's row; the setup's Claude tab shares the name. */
const agentItem = () => screen.getByText('Claude Code', { selector: 'li *' }).closest('li')!

describe('AccountCodingAgents', () => {
  it('shows the heading, then the setup, then the connected agents', async () => {
    mockListTokens.mockResolvedValue({ data: { apiKeys: [agentRow], total: 1 }, error: null })
    renderPage()
    const heading = screen.getByRole('heading', { name: 'Coding agents' })
    expect(screen.getByText(/signs in through your browser and acts as you/)).toBeInTheDocument()
    const setup = screen.getByText('Connect an agent')
    expect(screen.getByText(`${window.location.origin}/mcp`)).toBeInTheDocument()
    const list = screen.getByRole('heading', { name: 'Connected agents' })
    await screen.findByText('Claude Code', { selector: 'li *' })
    expect(heading.compareDocumentPosition(setup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(setup.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(list.compareDocumentPosition(agentItem()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows the setup while the list is still loading', () => {
    mockListTokens.mockReturnValue(new Promise(() => {}))
    renderPage()
    expect(screen.getByText('Connect an agent')).toBeInTheDocument()
    expect(screen.getByText('Loading…')).toBeInTheDocument()
  })

  it('lists only coding agents, with when each was last used and no token text', async () => {
    mockListTokens.mockResolvedValue({ data: { apiKeys: [ciRow, agentRow], total: 2 }, error: null })
    renderPage()
    await screen.findByText('Claude Code', { selector: 'li *' })
    expect(agentItem()).toHaveTextContent('Last used 2 minutes ago')
    expect(agentItem()).toHaveTextContent('1 workspace')
    expect(agentItem()).not.toHaveTextContent('otto_pat_')
    expect(screen.queryByText('ci-pipeline')).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Disconnect' })).toHaveLength(1)
  })

  it('says how to connect one when none is connected', async () => {
    mockListTokens.mockResolvedValue({ data: { apiKeys: [ciRow], total: 1 }, error: null })
    renderPage()
    expect(await screen.findByText(/No coding agents connected/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'How to connect an agent' })).toHaveAttribute(
      'href',
      expect.stringContaining('/coding-agents/'),
    )
  })

  it('shows the load error with a retry, and keeps the setup', async () => {
    mockListTokens.mockResolvedValueOnce({ data: null, error: { message: 'Server unavailable' } })
    mockListTokens.mockResolvedValueOnce({ data: { apiKeys: [agentRow], total: 1 }, error: null })
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('Server unavailable')
    expect(screen.getByText('Connect an agent')).toBeInTheDocument()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Claude Code', { selector: 'li *' })).toBeInTheDocument()
  })

  it('disconnects an agent after the confirm, by deleting its token', async () => {
    mockListTokens.mockResolvedValueOnce({ data: { apiKeys: [agentRow], total: 1 }, error: null })
    mockListTokens.mockResolvedValueOnce({ data: { apiKeys: [], total: 0 }, error: null })
    mockDeleteToken.mockResolvedValue({ data: {}, error: null })
    renderPage()
    const user = userEvent.setup()
    await screen.findByText('Claude Code', { selector: 'li *' })
    await user.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(await screen.findByText('Disconnect Claude Code?')).toBeInTheDocument()
    expect(mockDeleteToken).not.toHaveBeenCalled()
    const buttons = screen.getAllByRole('button', { name: 'Disconnect' })
    await user.click(buttons[buttons.length - 1]!)
    await waitFor(() => expect(mockDeleteToken).toHaveBeenCalledWith({ keyId: 'k-agent' }))
    expect(mockListTokens).toHaveBeenCalledTimes(2)
    expect(await screen.findByText(/No coding agents connected/)).toBeInTheDocument()
  })

  it('keeps the agent when the confirm is canceled', async () => {
    mockListTokens.mockResolvedValue({ data: { apiKeys: [agentRow], total: 1 }, error: null })
    renderPage()
    const user = userEvent.setup()
    await screen.findByText('Claude Code', { selector: 'li *' })
    await user.click(screen.getByRole('button', { name: 'Disconnect' }))
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(mockDeleteToken).not.toHaveBeenCalled()
    expect(mockListTokens).toHaveBeenCalledOnce()
  })
})
