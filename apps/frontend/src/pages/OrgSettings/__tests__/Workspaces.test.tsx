/**
 * Org Settings → Workspaces tab tests.
 *
 * Coverage:
 *   - Active workspaces under the org render in the table (sorted
 *     by createdAt); workspaces in OTHER orgs are filtered out.
 *   - Empty state when the org has no workspaces.
 *   - `+ New workspace` button visibility — role-gated through
 *     `useCanI('workspaces.create', orgId)`. Owner shows it;
 *     billing-only doesn't.
 *   - Submit on the create form calls `workspacesAPI.createInOrg`
 *     and reloads.
 *   - Inline soft-delete: clicking the trash icon opens the
 *     confirmation dialog; confirming calls `workspacesAPI.softDelete`
 *     and reloads.
 *
 * Mocking strategy: `useIdentity` provides the org+role so the real
 * `useCanI` hook can compute permissions (matches the picker test's
 * pattern). API surface mocked with `vi.hoisted` so the calls can be
 * asserted on.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import type { OrgWithRole, WorkspaceSummary } from '@/lib/api'

const apiState = vi.hoisted(() => ({
  list: vi.fn(),
  createInOrg: vi.fn(),
  softDelete: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    workspacesAPI: {
      ...actual.workspacesAPI,
      list: apiState.list,
      createInOrg: apiState.createInOrg,
      softDelete: apiState.softDelete,
    },
  }
})

const mockUseIdentity = vi.fn()
vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => mockUseIdentity(),
}))

const { OrgWorkspaces } = await import('../Workspaces')

const ACME_OWNER: OrgWithRole = {
  _id: 'org-acme',
  name: 'Acme Corp',
  slug: 'acme',
  role: 'owner',
  createdAt: '2026-01-01T00:00:00Z',
}
const ACME_MARKETING: WorkspaceSummary = {
  _id: 'ws-marketing',
  orgId: 'org-acme',
  name: 'Marketing',
  createdAt: '2026-01-02T00:00:00Z',
  updatedAt: '',
}
const ACME_SALES: WorkspaceSummary = {
  _id: 'ws-sales',
  orgId: 'org-acme',
  name: 'Sales',
  createdAt: '2026-01-03T00:00:00Z',
  updatedAt: '',
}
const OTHER_ORG_WS: WorkspaceSummary = {
  _id: 'ws-foreign',
  orgId: 'org-someone-else',
  name: 'Foreign',
  createdAt: '2026-01-04T00:00:00Z',
  updatedAt: '',
}

function setIdentity(
  role: OrgWithRole['role'],
  workspaceRoles: Record<string, 'admin' | 'tester' | 'reviewer'> = {
    // Default: caller is workspace-admin on every workspace in the
    // fixture. Override per-test when exercising the gating (e.g.
    // reviewer-only on a specific workspace should hide the trash).
    [ACME_MARKETING._id]: 'admin',
    [ACME_SALES._id]: 'admin',
  },
) {
  mockUseIdentity.mockReturnValue({
    state: {
      status: 'ready',
      identity: {
        user: { id: 'u1', email: 'a@b.c' },
        orgs: [{ ...ACME_OWNER, role }],
        workspaceRoles,
        needsOnboarding: false,
      },
    },
    refreshIdentity: vi.fn(),
  })
}

beforeEach(() => {
  apiState.list.mockReset()
  apiState.createInOrg.mockReset()
  apiState.softDelete.mockReset()
  mockUseIdentity.mockReset()
  setIdentity('owner')
})

afterEach(() => {
  vi.restoreAllMocks()
})

function renderTab(org: OrgWithRole = ACME_OWNER) {
  return render(
    <MemoryRouter>
      <OrgWorkspaces org={org} />
    </MemoryRouter>,
  )
}

describe('OrgWorkspaces — directory', () => {
  it('renders workspaces under the org, sorted by createdAt; filters out other orgs', async () => {
    apiState.list.mockResolvedValueOnce([ACME_SALES, ACME_MARKETING, OTHER_ORG_WS])
    renderTab()

    await screen.findByText('Marketing')
    const rows = screen.getAllByRole('row')
    // Header + 2 data rows (Foreign filtered out).
    expect(rows).toHaveLength(3)
    // Marketing (createdAt 01-02) comes before Sales (01-03).
    const dataRows = rows.slice(1)
    expect(within(dataRows[0]!).getByText('Marketing')).toBeInTheDocument()
    expect(within(dataRows[1]!).getByText('Sales')).toBeInTheDocument()
    // Foreign workspace from a different org is absent.
    expect(screen.queryByText('Foreign')).not.toBeInTheDocument()
  })

  it('shows the empty state when the org has no workspaces', async () => {
    apiState.list.mockResolvedValueOnce([])
    renderTab()
    await screen.findByText(/no workspaces yet/i)
  })

  it('surfaces an error when the initial list fails', async () => {
    apiState.list.mockRejectedValueOnce(new Error('boom'))
    renderTab()
    expect(await screen.findByRole('alert')).toHaveTextContent('boom')
  })
})

describe('OrgWorkspaces — role-gated affordances', () => {
  it('owner with workspace-admin on every row sees + New workspace and trash icons', async () => {
    apiState.list.mockResolvedValueOnce([ACME_MARKETING])
    renderTab()
    await screen.findByText('Marketing')

    expect(screen.getByRole('button', { name: /new workspace/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /delete marketing/i })).toBeInTheDocument()
  })

  it('billing-only sees neither + New workspace NOR any trash icon', async () => {
    // billing role has no `workspaces.create` AND no workspace-tier
    // grant — neither affordance should show.
    setIdentity('billing', {})
    apiState.list.mockResolvedValueOnce([ACME_MARKETING])
    renderTab({ ...ACME_OWNER, role: 'billing' })
    await screen.findByText('Marketing')

    expect(screen.queryByRole('button', { name: /new workspace/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /delete marketing/i })).not.toBeInTheDocument()
  })

  it('gates the trash icon PER ROW on workspaces.delete (an org member can create workspaces but only delete the ones they admin)', async () => {
    // The trash button must NOT be visible
    // for a row where the caller has only Reviewer/Tester grants
    // (those backend-403 on click). Per-row gating uses
    // useCanIWorkspace('workspaces.delete', ws._id).
    setIdentity('member', {
      [ACME_MARKETING._id]: 'admin',   // can delete this one
      [ACME_SALES._id]: 'reviewer',    // cannot delete this one
    })
    apiState.list.mockResolvedValueOnce([ACME_MARKETING, ACME_SALES])
    renderTab()
    await screen.findByText('Marketing')

    // + New workspace shows — org-tier `workspaces.create` (member
    // is included GitHub-style).
    expect(screen.getByRole('button', { name: /new workspace/i })).toBeInTheDocument()
    // Per-row: trash on Marketing (admin) only.
    expect(screen.getByRole('button', { name: /delete marketing/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /delete sales/i })).not.toBeInTheDocument()
  })
})

describe('OrgWorkspaces — deep link to workspace settings', () => {
  it('links to the workspace\'s General tab (avoids landing on Account → Profile default)', async () => {
    // Without an explicit `?tab=`, the
    // Settings shell defaults to Account → Profile and the gear
    // click lands on the wrong surface. Pin the workspace.general
    // tab in the href.
    apiState.list.mockResolvedValueOnce([ACME_MARKETING])
    renderTab()
    await screen.findByText('Marketing')

    const link = screen.getByRole('link', { name: /open marketing settings/i })
    expect(link).toHaveAttribute(
      'href',
      '/workspaces/ws-marketing/settings?tab=workspace.general',
    )
  })
})

describe('OrgWorkspaces — create flow', () => {
  it('opens the inline form, submits, calls createInOrg, and reloads', async () => {
    apiState.list.mockResolvedValueOnce([])
    apiState.createInOrg.mockResolvedValueOnce({
      _id: 'ws-new',
      orgId: 'org-acme',
      name: 'New WS',
      createdAt: '2026-05-17T00:00:00Z',
      updatedAt: '',
    })
    apiState.list.mockResolvedValueOnce([
      { _id: 'ws-new', orgId: 'org-acme', name: 'New WS', createdAt: '2026-05-17T00:00:00Z', updatedAt: '' },
    ])
    renderTab()
    await screen.findByText(/no workspaces yet/i)

    fireEvent.click(screen.getByRole('button', { name: /new workspace/i }))

    fireEvent.change(screen.getByLabelText(/workspace name/i), {
      target: { value: 'New WS' },
    })
    fireEvent.click(screen.getByRole('button', { name: /create workspace/i }))

    await waitFor(() => {
      expect(apiState.createInOrg).toHaveBeenCalledWith('org-acme', 'New WS')
    })
    expect(await screen.findByText('New WS')).toBeInTheDocument()
  })
})

describe('OrgWorkspaces — soft-delete flow', () => {
  it('opens the confirm dialog, confirms, calls softDelete, and reloads without the row', async () => {
    apiState.list.mockResolvedValueOnce([ACME_MARKETING, ACME_SALES])
    apiState.softDelete.mockResolvedValueOnce(undefined)
    apiState.list.mockResolvedValueOnce([ACME_SALES])
    renderTab()
    await screen.findByText('Marketing')

    fireEvent.click(screen.getByRole('button', { name: /delete marketing/i }))

    // Confirm dialog shows the workspace name in bold + a Cancel +
    // Delete button. Clicking Delete fires the soft-delete call.
    const dialogTitle = await screen.findByRole('heading', { name: /delete workspace\?/i })
    expect(dialogTitle).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^delete workspace$/i }))

    await waitFor(() => {
      expect(apiState.softDelete).toHaveBeenCalledWith('ws-marketing')
    })
    // After reload, Marketing is gone; Sales remains.
    await waitFor(() => {
      expect(screen.queryByText('Marketing')).not.toBeInTheDocument()
    })
    expect(screen.getByText('Sales')).toBeInTheDocument()
  })

  it('Cancel on the confirm dialog does not call softDelete', async () => {
    apiState.list.mockResolvedValueOnce([ACME_MARKETING])
    renderTab()
    await screen.findByText('Marketing')

    fireEvent.click(screen.getByRole('button', { name: /delete marketing/i }))
    await screen.findByRole('heading', { name: /delete workspace\?/i })

    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }))
    expect(apiState.softDelete).not.toHaveBeenCalled()
  })
})
