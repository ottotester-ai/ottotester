/**
 * /admin/orgs — directory + create-org modal tests.
 *
 * Covers:
 *   - Directory table renders with rows + owner email + workspace count
 *   - Filter narrows visible rows by name/slug/owner-email substring
 *   - Initial GET failure surfaces an error
 *   - Clicking "New organization" opens the modal; submitting calls
 *     `create({ name, ownerEmail })` and reloads the directory
 *   - Server-side "no user found" error is surfaced inline on the form
 *
 * Mock pattern mirrors `Pricing.test.tsx` — the API client is mocked
 * at module scope so no network harness is needed.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const apiState = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    adminOrgsAPI: {
      list: apiState.list,
      create: apiState.create,
    },
  }
})

const { OrgsPage } = await import('../index')

function makeRow(
  partial: Partial<import('@/lib/api').AdminOrgRow> & { id: string; name: string },
): import('@/lib/api').AdminOrgRow {
  return {
    slug: partial.name.toLowerCase().replace(/\s+/g, '-'),
    createdAt: '2026-05-01T00:00:00Z',
    workspaceCount: 0,
    ...partial,
  } as import('@/lib/api').AdminOrgRow
}

beforeEach(() => {
  apiState.list.mockReset()
  apiState.create.mockReset()
  apiState.list.mockResolvedValue([
    makeRow({
      id: 'org-1',
      name: 'Acme Corp',
      slug: 'acme-corp',
      ownerEmail: 'owner@acme.io',
      workspaceCount: 3,
    }),
    makeRow({
      id: 'org-2',
      name: 'Beta Widgets',
      slug: 'beta',
      ownerEmail: 'admin@beta.io',
      workspaceCount: 1,
    }),
    makeRow({
      id: 'org-3',
      name: 'Orphan',
      slug: 'orphan',
      workspaceCount: 0,
    }),
  ])
})

function renderPage() {
  return render(
    <MemoryRouter>
      <OrgsPage />
    </MemoryRouter>,
  )
}

describe('OrgsPage — directory', () => {
  it('renders a row per org with owner + workspace count', async () => {
    renderPage()
    expect(
      await screen.findByRole('heading', { name: /^Organizations$/, level: 1 }),
    ).toBeInTheDocument()
    expect(screen.getByText('Acme Corp')).toBeInTheDocument()
    expect(screen.getByText('Beta Widgets')).toBeInTheDocument()
    expect(screen.getByText('owner@acme.io')).toBeInTheDocument()
    expect(screen.getByText('admin@beta.io')).toBeInTheDocument()
    // Workspace count column carries the integer for each row.
    expect(screen.getByText('3')).toBeInTheDocument()
    // Orphan row (no owner) shows the placeholder italic copy.
    expect(screen.getByText(/no owner/i)).toBeInTheDocument()
  })

  it('filters by name, slug, and owner email substring (case-insensitive)', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Acme Corp')

    const filter = screen.getByLabelText(/filter/i)
    await user.type(filter, 'acme')
    expect(screen.getByText('Acme Corp')).toBeInTheDocument()
    expect(screen.queryByText('Beta Widgets')).not.toBeInTheDocument()

    await user.clear(filter)
    await user.type(filter, 'beta.io')
    expect(screen.getByText('Beta Widgets')).toBeInTheDocument()
    expect(screen.queryByText('Acme Corp')).not.toBeInTheDocument()
  })

  it('surfaces an error if the initial GET fails', async () => {
    apiState.list.mockReset()
    apiState.list.mockRejectedValueOnce(new Error('boom'))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('boom')
  })
})

describe('OrgsPage — create modal', () => {
  it('opens the modal, submits {name, ownerEmail}, and reloads the directory on success', async () => {
    apiState.create.mockResolvedValueOnce({ id: 'org-new', name: 'New Co', slug: 'new-co' })
    renderPage()
    await screen.findByText('Acme Corp')

    fireEvent.click(screen.getByRole('button', { name: /new organization/i }))

    const nameInput = screen.getByLabelText(/org name/i)
    const ownerInput = screen.getByLabelText(/owner email/i)
    fireEvent.change(nameInput, { target: { value: 'New Co' } })
    fireEvent.change(ownerInput, { target: { value: 'first@new.io' } })

    fireEvent.click(screen.getByRole('button', { name: /create organization/i }))

    await waitFor(() => {
      expect(apiState.create).toHaveBeenCalledWith({
        name: 'New Co',
        ownerEmail: 'first@new.io',
      })
    })
    // Directory reload happened (`list` called twice: initial + post-create).
    await waitFor(() => {
      expect(apiState.list).toHaveBeenCalledTimes(2)
    })
  })

  it('surfaces a server error inline on the form (e.g. owner email not found)', async () => {
    apiState.create.mockRejectedValueOnce(
      new Error('No user found with email "x@y.z" — they must sign up before they can be made an org owner.'),
    )
    renderPage()
    await screen.findByText('Acme Corp')

    fireEvent.click(screen.getByRole('button', { name: /new organization/i }))
    fireEvent.change(screen.getByLabelText(/org name/i), { target: { value: 'X' } })
    fireEvent.change(screen.getByLabelText(/owner email/i), {
      target: { value: 'x@y.z' },
    })
    fireEvent.click(screen.getByRole('button', { name: /create organization/i }))

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/no user found/i)
    })
  })
})
