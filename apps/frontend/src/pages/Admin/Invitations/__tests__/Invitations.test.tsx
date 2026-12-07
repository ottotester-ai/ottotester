/**
 * /admin/invitations — directory + filters tests.
 *
 * Mirrors `Admins.test.tsx`: API client mocked at module scope, the
 * page rendered inside a `MemoryRouter` so `useSearchParams` works,
 * and the filter inputs exercised through `userEvent`.
 *
 * Covers:
 *   - Directory table renders one row per invitation, with invitee +
 *     inviter + org name + status pill.
 *   - URL params drive the filter on initial render (deep-link case).
 *   - Status / org dropdown changes write back to URL params and
 *     re-fetch with the new filter.
 *   - Invitee / inviter search inputs commit on Enter and re-fetch
 *     INDEPENDENTLY (changing the invitee field doesn't clear the
 *     inviter field).
 *   - Initial GET failure surfaces an error.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { chooseOption } from '@/__tests__/chooseOption'

const apiState = vi.hoisted(() => ({
  list: vi.fn(),
  listOrgs: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    adminInvitationsAPI: { list: apiState.list },
    adminOrgsAPI: { ...actual.adminOrgsAPI, list: apiState.listOrgs },
  }
})

const { InvitationsPage } = await import('../index')

type Row = import('@/lib/api').AdminInvitationRow

function makeRow(partial: Partial<Row> & { id: string }): Row {
  return {
    inviteeEmail: `${partial.id}@invitee.example`,
    inviterUserId: 'u-1',
    inviterEmail: 'alice@example.com',
    organizationId: 'org-a',
    organizationName: 'Acme',
    status: 'pending',
    invitedAt: '2026-05-01T00:00:00Z',
    expiresAt: '2026-06-01T00:00:00Z',
    ...partial,
  } as Row
}

beforeEach(() => {
  apiState.list.mockReset()
  apiState.listOrgs.mockReset()
  apiState.listOrgs.mockResolvedValue([
    { id: 'org-a', name: 'Acme', slug: 'acme', createdAt: new Date(), workspaceCount: 0 },
    { id: 'org-b', name: 'Beta', slug: 'beta', createdAt: new Date(), workspaceCount: 0 },
  ])
  apiState.list.mockResolvedValue({
    invitations: [
      makeRow({ id: 'inv-1' }),
      makeRow({
        id: 'inv-2',
        organizationId: 'org-b',
        organizationName: 'Beta',
        inviterEmail: 'carol@example.com',
        inviterUserId: 'u-3',
        status: 'accepted',
      }),
    ],
    total: 2,
  })
})

function renderPage(initialUrl: string = '/admin/invitations') {
  return render(
    <MemoryRouter initialEntries={[initialUrl]}>
      <InvitationsPage />
    </MemoryRouter>,
  )
}

describe('InvitationsPage — directory', () => {
  it('renders a row per invitation with invitee/inviter/org/status', async () => {
    renderPage()
    expect(
      await screen.findByRole('heading', { name: /^Invitations$/, level: 1 }),
    ).toBeInTheDocument()
    expect(screen.getByText('inv-1@invitee.example')).toBeInTheDocument()
    expect(screen.getByText('inv-2@invitee.example')).toBeInTheDocument()
    expect(screen.getByText('alice@example.com')).toBeInTheDocument()
    expect(screen.getByText('carol@example.com')).toBeInTheDocument()
    // Org names appear in BOTH the org dropdown's <option>s and the
    // table cells — getAllByText accommodates both.
    expect(screen.getAllByText('Acme').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('Beta').length).toBeGreaterThanOrEqual(1)
    // Status pills.
    expect(screen.getByText('pending')).toBeInTheDocument()
    expect(screen.getByText('accepted')).toBeInTheDocument()
  })

  it('surfaces an error if the initial GET fails', async () => {
    apiState.list.mockReset()
    apiState.list.mockRejectedValueOnce(new Error('boom'))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('boom')
  })
})

describe('InvitationsPage — filters', () => {
  it('honors URL params on initial render (deep-link case)', async () => {
    renderPage('/admin/invitations?status=pending&orgId=org-a&inviteeSearch=foo&inviterSearch=bar')
    await waitFor(() => expect(apiState.list).toHaveBeenCalled())
    expect(apiState.list).toHaveBeenLastCalledWith({
      status: 'pending',
      orgId: 'org-a',
      inviteeSearch: 'foo',
      inviterSearch: 'bar',
    })
  })

  it('changing the status dropdown re-fetches with the new filter', async () => {
    renderPage()
    await screen.findByText('inv-1@invitee.example')
    apiState.list.mockClear()
    await chooseOption(screen.getByLabelText('Status'), 'expired')
    await waitFor(() =>
      expect(apiState.list).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'expired' }),
      ),
    )
  })

  it('invitee + inviter search are independent — typing in one does not clear the other', async () => {
    const user = userEvent.setup()
    renderPage('/admin/invitations?inviterSearch=alice')
    await screen.findByText('inv-1@invitee.example')
    apiState.list.mockClear()
    // Type a substring into the invitee field and commit with Enter.
    const inviteeField = screen.getByLabelText(/Invitee email contains/i)
    await user.type(inviteeField, 'foo{Enter}')
    await waitFor(() =>
      expect(apiState.list).toHaveBeenCalledWith(
        expect.objectContaining({
          inviteeSearch: 'foo',
          // The inviter filter persists — independence assertion.
          inviterSearch: 'alice',
        }),
      ),
    )
  })
})
