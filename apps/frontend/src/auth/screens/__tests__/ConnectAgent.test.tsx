/**
 * The approve screen a coding agent's browser sign-in lands on (ADR 0042).
 * The server calls are stand-ins; these pin what the person sees and what
 * is sent back.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockRequest = vi.fn()
const mockDecide = vi.fn()
const mockListWorkspaces = vi.fn()
const identity = vi.hoisted(() => ({ isSuperadmin: false }))

vi.mock('@/lib/api', () => ({
  agentConnectionsAPI: {
    request: (...args: unknown[]) => mockRequest(...args),
    decide: (...args: unknown[]) => mockDecide(...args),
  },
  workspacesAPI: { list: (...args: unknown[]) => mockListWorkspaces(...args) },
}))

vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => ({
    state: {
      status: 'ready',
      identity: {
        user: { id: 'u-1', email: 'casey@example.com', name: 'Casey Adams', isSuperadmin: identity.isSuperadmin },
        orgs: [],
        needsOnboarding: false,
      },
    },
    refreshIdentity: async () => {},
  }),
}))

vi.mock('@/auth/authClient', () => ({ authClient: { signOut: vi.fn() } }))

const { ConnectAgent } = await import('../ConnectAgent')

const QUERY = 'response_type=code&client_id=c-1&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback&state=s&sig=abc'

beforeEach(() => {
  identity.isSuperadmin = false
  window.history.pushState({}, '', `/oauth/consent?${QUERY}`)
  mockRequest.mockResolvedValue({ agentName: 'Claude Code', returnAddress: 'http://127.0.0.1:53682/callback' })
  mockListWorkspaces.mockResolvedValue([
    { _id: 'ws-1', name: 'Payments', orgId: 'o', createdAt: '', updatedAt: '' },
    { _id: 'ws-2', name: 'Storefront', orgId: 'o', createdAt: '', updatedAt: '' },
  ])
})

afterEach(() => {
  mockRequest.mockReset()
  mockDecide.mockReset()
  mockListWorkspaces.mockReset()
  document.querySelectorAll('iframe').forEach((f) => f.remove())
})

describe('ConnectAgent', () => {
  it('asks to let the agent in, as the signed-in person, and shows where it returns to', async () => {
    render(<ConnectAgent />)
    expect(await screen.findByRole('heading', { name: 'Let Claude Code use OttoTester?' })).toBeInTheDocument()
    expect(mockRequest).toHaveBeenCalledWith(QUERY)
    expect(screen.getByText('Claude Code is asking to work in OttoTester as you.')).toBeInTheDocument()
    expect(screen.getByText('casey@example.com')).toBeInTheDocument()
    expect(screen.getByText('http://127.0.0.1:53682/callback')).toBeInTheDocument()
    expect(screen.getByText(/an address on your own computer/)).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'All of my workspaces' })).toBeChecked()
    expect(screen.queryByText("It won't be able to")).not.toBeInTheDocument()
  })

  it('tells a Global Admin the agent will not get Global Admin', async () => {
    identity.isSuperadmin = true
    render(<ConnectAgent />)
    expect(await screen.findByText("It won't be able to")).toBeInTheDocument()
    expect(screen.getByText(/Coding agents never get Global Admin/)).toBeInTheDocument()
  })

  it('allows with all workspaces, hands the agent its reply, and says it is connected', async () => {
    mockDecide.mockResolvedValue({
      redirectUrl: 'http://127.0.0.1:53682/callback?code=abc&state=s',
      agentName: 'Claude Code',
      workspaceNames: null,
    })
    render(<ConnectAgent />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Allow' }))
    expect(mockDecide).toHaveBeenCalledWith(QUERY, true, 'all')
    expect(await screen.findByRole('heading', { name: 'Claude Code is connected' })).toBeInTheDocument()
    expect(screen.getByText('It can now use OttoTester as you, in all of your workspaces.')).toBeInTheDocument()
    expect(document.querySelector('iframe')?.getAttribute('src')).toBe('http://127.0.0.1:53682/callback?code=abc&state=s')
  })

  it('keeps Allow off until a workspace is ticked, then sends just those', async () => {
    mockDecide.mockResolvedValue({
      redirectUrl: 'http://127.0.0.1:53682/callback?code=abc',
      agentName: 'Claude Code',
      workspaceNames: ['Payments'],
    })
    render(<ConnectAgent />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('radio', { name: 'Limit to specific workspaces' }))
    expect(screen.getByRole('button', { name: 'Allow' })).toBeDisabled()
    await user.click(await screen.findByRole('checkbox', { name: 'Payments' }))
    await user.click(screen.getByRole('button', { name: 'Allow' }))
    expect(mockDecide).toHaveBeenCalledWith(QUERY, true, ['ws-1'])
    expect(await screen.findByText('It can now use OttoTester as you, in Payments.')).toBeInTheDocument()
  })

  it('says nothing changed after Cancel', async () => {
    mockDecide.mockResolvedValue({
      redirectUrl: 'http://127.0.0.1:53682/callback?error=access_denied',
      agentName: 'Claude Code',
      workspaceNames: null,
    })
    render(<ConnectAgent />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(mockDecide).toHaveBeenCalledWith(QUERY, false, 'all')
    expect(await screen.findByRole('heading', { name: 'Claude Code was not connected' })).toBeInTheDocument()
    expect(screen.getByText("Nothing changed. Claude Code can't use OttoTester.")).toBeInTheDocument()
  })

  it("says so when the sign-in request can't be read", async () => {
    mockRequest.mockRejectedValue(new Error('This sign-in link is not valid or has expired. Start again from your coding agent.'))
    render(<ConnectAgent />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/not valid or has expired/))
  })
})
