/**
 * /admin/admins — directory + add/revoke tests.
 *
 * Covers:
 *   - Directory table renders rows with email + grantor + grantedAt.
 *   - Bootstrap grantor renders as "System (env bootstrap)".
 *   - Filtering / sort: page sorts by API-returned order (already
 *     grantedAt asc) and shows "(you)" on the current user's row.
 *   - Initial GET failure surfaces an error.
 *   - Add modal: submits {email} and reloads the directory.
 *   - Add modal: server error rendered inline on the form.
 *   - Self-revoke button is DISABLED with the explanatory title.
 *   - Revoke happy path: confirm + API call + reload.
 *   - Revoke server error rendered above the table.
 *
 * Mock pattern mirrors `Orgs.test.tsx` — API client mocked at module
 * scope, identity mocked so `useIdentityReady` returns the test
 * caller's id.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
// Revoke now goes through the shared themed confirm (useConfirm)
// instead of native window.confirm — the page must render under a
// ConfirmProvider and tests drive the rendered dialog's buttons.
import { ConfirmProvider } from '@/hooks/useConfirm'

const apiState = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  revoke: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    adminSuperadminGrantsAPI: {
      list: apiState.list,
      create: apiState.create,
      revoke: apiState.revoke,
    },
  }
})

// `useIdentityReady` lives at `@/hooks/useIdentity`. Mock it so the
// current-user id can be set per test (drives the self-row disabled
// state and the "(you)" label).
const identityState = vi.hoisted(() => ({
  userId: 'sa-1',
  email: 'sa@x.io',
}))

vi.mock('@/hooks/useIdentity', () => ({
  useIdentityReady: () => ({
    user: { id: identityState.userId, email: identityState.email },
    orgs: [],
    needsOnboarding: false,
    features: {},
    refreshIdentity: vi.fn(),
  }),
}))

const { AdminsPage } = await import('../index')

type Row = import('@/lib/api').AdminSuperadminGrantRow

function makeRow(partial: Partial<Row> & { id: string; userId: string }): Row {
  return {
    email: `${partial.userId}@x.io`,
    grantedBy: 'sa-1',
    grantedByEmail: 'sa@x.io',
    grantedAt: '2026-05-01T00:00:00Z',
    ...partial,
  } as Row
}

beforeEach(() => {
  apiState.list.mockReset()
  apiState.create.mockReset()
  apiState.revoke.mockReset()
  identityState.userId = 'sa-1'
  identityState.email = 'sa@x.io'
  apiState.list.mockResolvedValue([
    makeRow({
      id: 'g-1',
      userId: 'sa-1',
      email: 'sa@x.io',
      grantedBy: 'system:bootstrap',
      grantedByEmail: null,
    }),
    makeRow({
      id: 'g-2',
      userId: 'u-2',
      email: 'alice@x.io',
      grantedBy: 'sa-1',
      grantedByEmail: 'sa@x.io',
    }),
  ])
})

function renderPage() {
  return render(
    <ConfirmProvider>
      <MemoryRouter>
        <AdminsPage />
      </MemoryRouter>
    </ConfirmProvider>,
  )
}

/** Click the enabled per-row "Revoke" button, then resolve the themed
 * confirm dialog that opens. The dialog's confirm button also reads
 * "Revoke" (confirmLabel) — it's distinguished from the row buttons
 * because it appears inside the dialog heading's panel. */
async function clickRevokeAndConfirm(decision: 'confirm' | 'cancel') {
  const rowButtons = screen.getAllByRole('button', { name: /^revoke$/i })
  const enabled = rowButtons.find((b) => !(b as HTMLButtonElement).disabled)!
  await userEvent.click(enabled)
  // Dialog opened — scope to its panel via the heading.
  const heading = await screen.findByRole('heading', { name: /Remove Global Admin access\?/i })
  const dialog = heading.closest('div[class*="rounded-lg"]') as HTMLElement
  const label = decision === 'confirm' ? /^revoke$/i : /^cancel$/i
  await userEvent.click(within(dialog).getByRole('button', { name: label }))
}

describe('AdminsPage — directory', () => {
  it('renders a row per grant with email + grantor + bootstrap-grantor label', async () => {
    renderPage()
    expect(
      await screen.findByRole('heading', { name: /^Admins$/, level: 1 }),
    ).toBeInTheDocument()
    // sa@x.io appears twice: the grantee email on row 1, and as the
    // grantor email column on row 2 — findAllByText accommodates both.
    // The heading shows before the list arrives, so wait for the rows.
    expect((await screen.findAllByText('sa@x.io')).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('alice@x.io')).toBeInTheDocument()
    // Bootstrap grantor renders as the friendly sentinel label.
    expect(screen.getByText(/System \(env bootstrap\)/)).toBeInTheDocument()
    // "(you)" label appears on the current user's row.
    expect(screen.getByText(/\(you\)/i)).toBeInTheDocument()
  })

  it('labels the first-account grant as the system', async () => {
    apiState.list.mockResolvedValue([
      makeRow({ id: 'first-account', userId: 'sa-1', email: 'sa@x.io', grantedBy: 'system:first-account', grantedByEmail: null }),
    ])
    renderPage()
    expect(await screen.findByText('System (first account)')).toBeInTheDocument()
  })

  it('surfaces an error if the initial GET fails', async () => {
    apiState.list.mockReset()
    apiState.list.mockRejectedValueOnce(new Error('boom'))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('boom')
  })
})

describe('AdminsPage — add modal', () => {
  it('opens the modal, submits {email}, and reloads the directory on success', async () => {
    apiState.create.mockResolvedValueOnce(
      makeRow({ id: 'g-3', userId: 'u-3', email: 'new@x.io' }),
    )
    renderPage()
    await screen.findByText('alice@x.io')

    fireEvent.click(screen.getByRole('button', { name: /^add admin$/i }))

    const emailInput = screen.getByLabelText(/^email$/i)
    fireEvent.change(emailInput, { target: { value: 'new@x.io' } })

    fireEvent.click(screen.getByRole('button', { name: /make global admin/i }))

    await waitFor(() => {
      expect(apiState.create).toHaveBeenCalledWith('new@x.io')
    })
    // Directory reload happened (`list` called twice: initial + post-create).
    await waitFor(() => {
      expect(apiState.list).toHaveBeenCalledTimes(2)
    })
  })

  it('surfaces a server error inline on the form (e.g. email not found)', async () => {
    apiState.create.mockRejectedValueOnce(
      new Error('No user found with email "ghost@x.io" — they must sign up before they can be granted superadmin.'),
    )
    renderPage()
    await screen.findByText('alice@x.io')

    fireEvent.click(screen.getByRole('button', { name: /^add admin$/i }))
    const emailInput = screen.getByLabelText(/^email$/i)
    fireEvent.change(emailInput, { target: { value: 'ghost@x.io' } })
    fireEvent.click(screen.getByRole('button', { name: /make global admin/i }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/No user found/)
    // Modal stays open; create not retried by reload.
    expect(apiState.list).toHaveBeenCalledTimes(1)
  })
})

describe('AdminsPage — revoke', () => {
  it('disables the revoke button on the current user\'s row (defense in depth alongside the server 403)', async () => {
    renderPage()
    await screen.findByText('alice@x.io')
    // Find both revoke buttons; the one on the current user's row
    // (sa-1, the row carrying "(you)") must be disabled.
    const rows = screen.getAllByRole('row')
    // First row is the header; skip it.
    const dataRows = rows.slice(1)
    const selfRow = dataRows.find((r) => r.textContent?.includes('(you)'))!
    const otherRow = dataRows.find((r) => !r.textContent?.includes('(you)'))!
    const selfRevoke = selfRow.querySelector('button')
    const otherRevoke = otherRow.querySelector('button')
    expect(selfRevoke).toBeDisabled()
    expect(otherRevoke).not.toBeDisabled()
    // The disabled button's title names the rule so the operator
    // understands why the affordance is off.
    expect(selfRevoke).toHaveAttribute('title', expect.stringMatching(/cannot revoke your own/i))
  })

  it('revoke happy path: confirms, calls API with the userId, reloads', async () => {
    apiState.revoke.mockResolvedValueOnce(undefined)
    renderPage()
    await screen.findByText('alice@x.io')

    await clickRevokeAndConfirm('confirm')

    await waitFor(() => {
      expect(apiState.revoke).toHaveBeenCalledWith('u-2')
    })
    // Reload after success — list called twice.
    await waitFor(() => {
      expect(apiState.list).toHaveBeenCalledTimes(2)
    })
  })

  it('revoke cancel: confirm dismissed → no API call, no reload', async () => {
    renderPage()
    await screen.findByText('alice@x.io')

    await clickRevokeAndConfirm('cancel')

    expect(apiState.revoke).not.toHaveBeenCalled()
    expect(apiState.list).toHaveBeenCalledTimes(1)
  })

  it('revoke server error renders above the table', async () => {
    apiState.revoke.mockRejectedValueOnce(new Error('not allowed'))
    renderPage()
    await screen.findByText('alice@x.io')

    await clickRevokeAndConfirm('confirm')

    expect(await screen.findByRole('alert')).toHaveTextContent('not allowed')
    // No reload on error.
    expect(apiState.list).toHaveBeenCalledTimes(1)
  })
})
