/**
 * Workspace Settings → Members, display-name rendering.
 *
 * Before this change the table printed raw Mongo ids in the Subject
 * and Granted by columns, so an admin could not tell who had access.
 * These tests pin the rendered strings — the thing the user actually
 * reads — rather than the props behind them.
 *
 * The unresolved cases are the point. Names arrive from a fail-soft
 * lookup that omits users it cannot find and degrades to `{}` on a
 * database failure, so "no name available" is a routine state. The
 * table must keep rendering every row in that state, showing the id.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const workspaceMembersAPIMock = {
  list: vi.fn(),
  grant: vi.fn(),
  updateRole: vi.fn(),
  revoke: vi.fn(),
}

const teamsAPIMock = { list: vi.fn() }

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    workspaceMembersAPI: workspaceMembersAPIMock,
    teamsAPI: teamsAPIMock,
  }
})

// The page renders for admins only; both gates true keeps the action
// affordances (and the role <select>) on screen.
vi.mock('@/hooks/useCanI', () => ({
  useCanI: vi.fn(() => true),
  useCanIWorkspace: vi.fn(() => true),
}))

vi.mock('@/hooks/useConfirm', () => ({
  useConfirm: () => vi.fn(async () => false),
}))

const { WorkspaceMembers } = await import('@/pages/WorkspaceSettings/Members')

const WS = { _id: 'ws-1', orgId: 'org-1', name: 'Demos' } as never

const userRow = {
  _id: 'm-1',
  workspaceId: 'ws-1',
  subjectType: 'user' as const,
  subjectId: 'u-subject',
  role: 'admin' as const,
  grantedBy: 'u-grantor',
  grantedOrigin: 'direct' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

const teamRow = {
  ...userRow,
  _id: 'm-2',
  subjectType: 'team' as const,
  subjectId: 't-1',
  role: 'tester' as const,
}

beforeEach(() => {
  vi.clearAllMocks()
  teamsAPIMock.list.mockResolvedValue([])
})

describe('WorkspaceMembers — subject and grantor names', () => {
  it('shows the name and email instead of the raw user id', async () => {
    workspaceMembersAPIMock.list.mockResolvedValueOnce({
      memberships: [userRow],
      users: {
        'u-subject': { name: 'Ada Lovelace', email: 'ada@x.io' },
        'u-grantor': { name: 'Grace Hopper', email: 'grace@x.io' },
      },
      teams: {},
    })
    render(<WorkspaceMembers workspace={WS} />)

    await waitFor(() => expect(screen.getByText('Ada Lovelace')).toBeInTheDocument())
    expect(screen.getByText('ada@x.io')).toBeInTheDocument()
    // Granted by resolves too — it was a truncated id before.
    expect(screen.getByText('Grace Hopper')).toBeInTheDocument()
    // The id is gone from the visible text.
    expect(screen.queryByText('u-subject')).not.toBeInTheDocument()
  })

  it('names a team subject from the teams map', async () => {
    workspaceMembersAPIMock.list.mockResolvedValueOnce({
      memberships: [teamRow],
      users: { 'u-grantor': { name: 'Grace Hopper', email: 'grace@x.io' } },
      teams: { 't-1': { name: 'Platform' } },
    })
    render(<WorkspaceMembers workspace={WS} />)

    await waitFor(() => expect(screen.getByText('Platform')).toBeInTheDocument())
    expect(screen.queryByText('t-1')).not.toBeInTheDocument()
  })

  it('falls back to the email when the user has no name', async () => {
    workspaceMembersAPIMock.list.mockResolvedValueOnce({
      memberships: [userRow],
      users: { 'u-subject': { email: 'ada@x.io' }, 'u-grantor': { email: 'grace@x.io' } },
      teams: {},
    })
    render(<WorkspaceMembers workspace={WS} />)

    await waitFor(() => expect(screen.getByText('ada@x.io')).toBeInTheDocument())
    // The email is the primary label here, so it must not also render
    // as a secondary line beneath itself.
    expect(screen.getAllByText('ada@x.io')).toHaveLength(1)
  })

  it('still renders the row as an id when nothing resolves', async () => {
    // The whole lookup degraded — the admin loses names, not the table.
    workspaceMembersAPIMock.list.mockResolvedValueOnce({
      memberships: [userRow],
      users: {},
      teams: {},
    })
    render(<WorkspaceMembers workspace={WS} />)

    await waitFor(() => expect(screen.getByText('u-subject')).toBeInTheDocument())
    expect(screen.getByText('u-grantor')).toBeInTheDocument()
  })

  it('labels the role control with the person, not the id', async () => {
    workspaceMembersAPIMock.list.mockResolvedValueOnce({
      memberships: [userRow],
      users: {
        'u-subject': { name: 'Ada Lovelace', email: 'ada@x.io' },
        'u-grantor': { name: 'Grace Hopper', email: 'grace@x.io' },
      },
      teams: {},
    })
    render(<WorkspaceMembers workspace={WS} />)

    await waitFor(() =>
      expect(screen.getByLabelText('Role for Ada Lovelace')).toBeInTheDocument(),
    )
  })

  it('is a named table, each row named by its subject, whose role picker saves a pick once', async () => {
    // The keys are checked in Chromium, where React Aria's table moves
    // focus as it does for people: Enter or Space opens the picker, a pick
    // saves and focus comes back to it, and the arrows don't open it.
    const user = userEvent.setup()
    workspaceMembersAPIMock.list.mockResolvedValue({
      memberships: [userRow],
      users: {
        'u-subject': { name: 'Ada Lovelace', email: 'ada@x.io' },
        'u-grantor': { name: 'Grace Hopper', email: 'grace@x.io' },
      },
      teams: {},
    })
    workspaceMembersAPIMock.updateRole.mockResolvedValue({})
    render(<WorkspaceMembers workspace={WS} />)

    const table = await screen.findByRole('grid', { name: 'Members' })
    await waitFor(() => expect(within(table).getByRole('rowheader')).toHaveTextContent('Ada Lovelace'))
    await user.click(within(table).getByRole('button', { name: /Role for Ada Lovelace/ }))
    await user.click(await screen.findByRole('option', { name: 'reviewer' }))
    await waitFor(() => expect(workspaceMembersAPIMock.updateRole).toHaveBeenCalledTimes(1))
    expect(workspaceMembersAPIMock.updateRole.mock.calls[0]).toEqual(['ws-1', 'user', 'u-subject', 'reviewer'])
  })

  it('keeps the creator note on an auto-granted row', async () => {
    workspaceMembersAPIMock.list.mockResolvedValueOnce({
      memberships: [{ ...userRow, grantedOrigin: 'workspace-creator-auto' as const }],
      users: { 'u-grantor': { name: 'Grace Hopper', email: 'grace@x.io' } },
      teams: {},
    })
    render(<WorkspaceMembers workspace={WS} />)

    await waitFor(() => expect(screen.getByText('(creator)')).toBeInTheDocument())
    expect(screen.getByText('Grace Hopper')).toBeInTheDocument()
  })
})
