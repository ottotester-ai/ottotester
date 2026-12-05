/**
 * Org Settings → Recovery tab tests.
 *
 * Coverage:
 *   - Renders soft-deleted workspaces under THIS org; filters out
 *     workspaces from other orgs (GitHub-style scoping).
 *   - Empty state when no soft-deleted workspaces exist for this org.
 *   - "Restore" button calls `recoveryAPI.recoverWorkspace` and
 *     reloads.
 *   - Time-remaining formatter renders days / hours / "less than 1
 *     hour" depending on the recoverableUntil window.
 *   - Initial load error is surfaced.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { OrgWithRole, RecoverableWorkspace } from '@/lib/api'

const apiState = vi.hoisted(() => ({
  list: vi.fn(),
  recoverWorkspace: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    recoveryAPI: {
      ...actual.recoveryAPI,
      list: apiState.list,
      recoverWorkspace: apiState.recoverWorkspace,
    },
  }
})

const { OrgRecovery } = await import('../Recovery')

const ACME: OrgWithRole = {
  _id: 'org-acme',
  name: 'Acme Corp',
  slug: 'acme',
  role: 'owner',
  createdAt: '2026-01-01T00:00:00Z',
}

function recoverable(
  partial: Partial<RecoverableWorkspace> & { _id: string; name: string },
): RecoverableWorkspace {
  return {
    orgId: 'org-acme',
    deletedAt: '2026-05-10T00:00:00Z',
    recoverableUntil: Date.now() + 25 * 24 * 60 * 60 * 1000,
    ...partial,
  } as RecoverableWorkspace
}

beforeEach(() => {
  apiState.list.mockReset()
  apiState.recoverWorkspace.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

function renderTab() {
  return render(<OrgRecovery org={ACME} />)
}

describe('OrgRecovery — directory', () => {
  it('renders soft-deleted workspaces under this org, filters out others', async () => {
    apiState.list.mockResolvedValueOnce({
      orgs: [],
      workspaces: [
        recoverable({ _id: 'ws-1', name: 'Old Marketing', orgId: 'org-acme' }),
        recoverable({ _id: 'ws-2', name: 'Old Sales', orgId: 'org-acme' }),
        recoverable({ _id: 'ws-3', name: 'Foreign', orgId: 'org-someone-else' }),
      ],
    })
    renderTab()

    expect(await screen.findByText('Old Marketing')).toBeInTheDocument()
    expect(screen.getByText('Old Sales')).toBeInTheDocument()
    // Filtered out — different orgId.
    expect(screen.queryByText('Foreign')).not.toBeInTheDocument()
  })

  it('shows the empty state when no soft-deleted workspaces exist for this org', async () => {
    apiState.list.mockResolvedValueOnce({ orgs: [], workspaces: [] })
    renderTab()
    await screen.findByText(/no deleted workspaces/i)
  })

  it('surfaces an error when the initial list fails', async () => {
    apiState.list.mockRejectedValueOnce(new Error('boom'))
    renderTab()
    expect(await screen.findByRole('alert')).toHaveTextContent('boom')
  })
})

describe('OrgRecovery — restore flow', () => {
  it('Restore calls recoverWorkspace and removes the row on reload', async () => {
    apiState.list.mockResolvedValueOnce({
      orgs: [],
      workspaces: [
        recoverable({ _id: 'ws-1', name: 'Old Marketing' }),
        recoverable({ _id: 'ws-2', name: 'Old Sales' }),
      ],
    })
    apiState.recoverWorkspace.mockResolvedValueOnce(undefined)
    apiState.list.mockResolvedValueOnce({
      orgs: [],
      workspaces: [recoverable({ _id: 'ws-2', name: 'Old Sales' })],
    })
    renderTab()
    await screen.findByText('Old Marketing')

    // First Restore button → Old Marketing's row (table is sorted by
    // deletedAt asc; both rows have the same deletedAt in the
    // fixture, so order matches insertion which puts ws-1 first).
    const buttons = screen.getAllByRole('button', { name: /restore/i })
    fireEvent.click(buttons[0]!)

    await waitFor(() => {
      expect(apiState.recoverWorkspace).toHaveBeenCalledWith('ws-1')
    })
    await waitFor(() => {
      expect(screen.queryByText('Old Marketing')).not.toBeInTheDocument()
    })
    expect(screen.getByText('Old Sales')).toBeInTheDocument()
  })

  it('surfaces an action error if Restore fails', async () => {
    apiState.list.mockResolvedValueOnce({
      orgs: [],
      workspaces: [recoverable({ _id: 'ws-1', name: 'Old Marketing' })],
    })
    apiState.recoverWorkspace.mockRejectedValueOnce(new Error('window expired'))
    renderTab()
    await screen.findByText('Old Marketing')

    fireEvent.click(screen.getByRole('button', { name: /restore/i }))

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/window expired/i)
    })
  })
})

describe('OrgRecovery — time-remaining formatter', () => {
  it('renders "N days" when more than 24h remain', async () => {
    apiState.list.mockResolvedValueOnce({
      orgs: [],
      workspaces: [
        recoverable({
          _id: 'ws-1',
          name: 'Old A',
          // ~23 days remaining
          recoverableUntil: Date.now() + 23 * 24 * 60 * 60 * 1000 + 5 * 60 * 60 * 1000,
        }),
      ],
    })
    renderTab()
    expect(await screen.findByText('23 days')).toBeInTheDocument()
  })

  it('renders "N hours" when less than 24h remain', async () => {
    // Add a small buffer so the floor-to-hour calculation isn't
    // shaved to 6 by sub-second timing drift between this Date.now()
    // and the formatter's Date.now().
    apiState.list.mockResolvedValueOnce({
      orgs: [],
      workspaces: [
        recoverable({
          _id: 'ws-1',
          name: 'Old B',
          recoverableUntil: Date.now() + 7 * 60 * 60 * 1000 + 5 * 60 * 1000,
        }),
      ],
    })
    renderTab()
    expect(await screen.findByText('7 hours')).toBeInTheDocument()
  })

  it('renders "less than 1 hour" near expiration', async () => {
    apiState.list.mockResolvedValueOnce({
      orgs: [],
      workspaces: [
        recoverable({
          _id: 'ws-1',
          name: 'Old C',
          recoverableUntil: Date.now() + 30 * 60 * 1000,
        }),
      ],
    })
    renderTab()
    expect(await screen.findByText('less than 1 hour')).toBeInTheDocument()
  })
})
